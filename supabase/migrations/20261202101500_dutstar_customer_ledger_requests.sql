-- Customer ledger requests for the DUTSTAR Cloudflare Worker.
-- This is a simulation/internal-ledger workflow only: it creates pending
-- deposit/withdrawal requests and never moves money through external rails.
BEGIN;

CREATE OR REPLACE FUNCTION private.dutstar_customer_ledger_request_v1(
  p_type text,
  p_currency text,
  p_amount_minor bigint,
  p_idempotency_key text,
  p_description text DEFAULT NULL,
  p_saved_payment_method_id uuid DEFAULT NULL,
  p_payment_method text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id text := private.dutstar_current_clerk_user_id();
  v_user public.bank_users%ROWTYPE;
  v_wallet public.bank_wallets%ROWTYPE;
  v_method public.bank_saved_payment_methods%ROWTYPE;
  v_existing public.bank_sandbox_requests%ROWTYPE;
  v_transaction public.bank_transactions%ROWTYPE;
  v_request public.bank_sandbox_requests%ROWTYPE;
  v_balance numeric := 0;
  v_reserved numeric := 0;
  v_summary text;
  v_reference text;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'verified customer identity required' USING ERRCODE = '42501';
  END IF;
  IF p_type NOT IN ('deposit','withdrawal')
     OR p_currency NOT IN ('USD','EUR','GBP','NGN','CAD','AUD')
     OR p_amount_minor IS NULL OR p_amount_minor <= 0
     OR p_idempotency_key IS NULL
     OR p_idempotency_key !~ '^[A-Za-z0-9._:-]{8,128}$'
     OR (p_description IS NOT NULL AND length(p_description) > 240) THEN
    RAISE EXCEPTION 'invalid ledger request' USING ERRCODE = '22023';
  END IF;
  IF (p_type = 'deposit' AND (p_saved_payment_method_id IS NOT NULL OR p_payment_method IS NOT NULL))
     OR (p_type = 'withdrawal' AND (p_saved_payment_method_id IS NULL OR p_payment_method NOT IN ('bank_card','bank_account'))) THEN
    RAISE EXCEPTION 'invalid withdrawal destination' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_idempotency_key)::bigint);
  SELECT * INTO v_existing
    FROM public.bank_sandbox_requests
   WHERE idempotency_key = p_idempotency_key
   LIMIT 1;
  IF FOUND THEN
    IF v_existing.user_id <> v_user_id OR v_existing.type::text <> p_type
       OR v_existing.currency::text <> p_currency
       OR v_existing.amount_minor <> p_amount_minor
       OR v_existing.saved_payment_method_id IS DISTINCT FROM p_saved_payment_method_id
       OR v_existing.payment_method IS DISTINCT FROM p_payment_method THEN
      RAISE EXCEPTION 'idempotency reference already used' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'id',v_existing.id,'reference',v_existing.reference,'type',v_existing.type,
      'currency',v_existing.currency,'amountMinor',v_existing.amount_minor::text,
      'status',v_existing.status,'createdAt',v_existing.created_at
    );
  END IF;

  SELECT * INTO v_user FROM public.bank_users WHERE id = v_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'customer account not found' USING ERRCODE = 'P0002'; END IF;
  IF v_user.account_status <> 'active' THEN
    RAISE EXCEPTION 'customer account restricted' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_wallet FROM public.bank_wallets
   WHERE user_id = v_user_id AND currency::text = p_currency
   FOR UPDATE;
  IF NOT FOUND OR v_wallet.status <> 'active' THEN
    RAISE EXCEPTION 'active wallet unavailable' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.bank_restrictions r
     WHERE r.user_id = v_user_id
       AND (r.wallet_id IS NULL OR r.wallet_id = v_wallet.id)
       AND r.status = 'active' AND r.effective_at <= now()
       AND (r.expires_at IS NULL OR r.expires_at > now())
       AND (r.restriction_type IN ('suspend_user','read_only','under_review')
            OR (p_type = 'deposit' AND r.restriction_type = 'restrict_deposits')
            OR (p_type = 'withdrawal' AND r.restriction_type IN ('restrict_withdrawals','restrict_outgoing_transfers','freeze_wallet')))
  ) THEN RAISE EXCEPTION 'operation restricted' USING ERRCODE = '42501'; END IF;

  IF p_type = 'deposit' THEN
    IF NOT v_wallet.deposits_enabled THEN RAISE EXCEPTION 'wallet deposits disabled' USING ERRCODE = '42501'; END IF;
    IF NOT (
      (v_user.vault_subscription_status = 'active'
       AND v_user.vault_subscription_expires_at > now())
      OR EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
                  WHERE e.user_id = v_user_id AND (e.expires_at IS NULL OR e.expires_at > now()))
    ) THEN RAISE EXCEPTION 'active private vault access required' USING ERRCODE = '42501'; END IF;
  ELSE
    IF NOT v_wallet.withdrawals_enabled THEN RAISE EXCEPTION 'wallet withdrawals disabled' USING ERRCODE = '42501'; END IF;
    SELECT * INTO v_method FROM public.bank_saved_payment_methods
     WHERE id = p_saved_payment_method_id AND user_id = v_user_id
       AND method = p_payment_method AND deleted_at IS NULL
     FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'active saved withdrawal destination required' USING ERRCODE = '22023'; END IF;
    v_summary := CASE
      WHEN v_method.method = 'bank_card'
        THEN upper(coalesce(v_method.card_brand,'Card')) || ' card ·••• ' || v_method.last_four
      ELSE coalesce(v_method.bank_name,'Bank') || ' · ' || coalesce(v_method.account_holder,'Account holder') || ' · •••• ' || v_method.last_four
    END;
    SELECT coalesce(sum(CASE WHEN side = 'credit' THEN amount_minor ELSE -amount_minor END),0)
      INTO v_balance FROM public.bank_ledger_entries WHERE wallet_id = v_wallet.id;
    SELECT coalesce(sum(q.amount_minor),0) INTO v_reserved
      FROM public.bank_sandbox_requests q
      JOIN public.bank_transactions t ON t.id = q.transaction_id
     WHERE q.user_id = v_user_id AND q.type = 'withdrawal'
       AND q.status IN ('pending_review','pending_provider_setup')
       AND t.from_wallet_id = v_wallet.id;
    IF v_balance - v_reserved < p_amount_minor THEN
      RAISE EXCEPTION 'insufficient available ledger balance' USING ERRCODE = '22023';
    END IF;
  END IF;

  v_reference := 'DUT-' || upper(replace(gen_random_uuid()::text,'-',''));
  INSERT INTO public.bank_transactions(
    reference,idempotency_key,initiated_by_user_id,from_user_id,to_user_id,
    from_wallet_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,
    counterparty,description,mode,receipt_template
  ) VALUES (
    v_reference,p_idempotency_key,v_user_id,
    CASE WHEN p_type='withdrawal' THEN v_user_id ELSE NULL END,
    CASE WHEN p_type='deposit' THEN v_user_id ELSE NULL END,
    CASE WHEN p_type='withdrawal' THEN v_wallet.id ELSE NULL END,
    CASE WHEN p_type='deposit' THEN v_wallet.id ELSE NULL END,
    CASE WHEN p_type='deposit' THEN 'deposit_request'::public.bank_transaction_type
         ELSE 'withdrawal_request'::public.bank_transaction_type END,
    'pending'::public.bank_transaction_status,p_currency::public.bank_currency_code,
    p_amount_minor,0,NULL,
    coalesce(nullif(btrim(p_description),''), CASE WHEN p_type='deposit'
      THEN 'Deposit request awaiting administrator review'
      ELSE 'Withdrawal request awaiting administrator review' END),
    'internal_ledger',v_user.preferred_receipt_template
  ) RETURNING * INTO v_transaction;

  INSERT INTO public.bank_sandbox_requests(
    user_id,transaction_id,reference,idempotency_key,type,currency,
    saved_payment_method_id,payment_method,payment_method_summary,
    amount_minor,status
  ) VALUES (
    v_user_id,v_transaction.id,v_reference,p_idempotency_key,
    p_type::public.bank_request_type,p_currency::public.bank_currency_code,
    p_saved_payment_method_id,p_payment_method,v_summary,p_amount_minor,'pending_review'
  ) RETURNING * INTO v_request;

  INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
  VALUES (v_user_id,v_user_id,'create_'||p_type||'_request',
    'Customer submitted '||p_type||' request '||v_reference||' for administrator review; no external money movement occurred.');

  RETURN jsonb_build_object(
    'id',v_request.id,'reference',v_request.reference,'type',v_request.type,
    'currency',v_request.currency,'amountMinor',v_request.amount_minor::text,
    'status',v_request.status,'createdAt',v_request.created_at
  );
END;
$function$;

ALTER FUNCTION private.dutstar_customer_ledger_request_v1(text,text,bigint,text,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dutstar_customer_ledger_request_v1(text,text,bigint,text,text,uuid,text)
  FROM PUBLIC, anon, authenticated, dutstar_admin_read, dutstar_admin_write;
GRANT USAGE ON SCHEMA private TO dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_customer_ledger_request_v1(text,text,bigint,text,text,uuid,text)
  TO dutstar_api;

COMMIT;
