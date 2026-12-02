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
       AND (r.restriction_type IN ('suspend_user','read_only','under_review','freeze_wallet')
            OR (p_type = 'deposit' AND r.restriction_type = 'restrict_deposits')
            OR (p_type = 'withdrawal' AND r.restriction_type IN ('restrict_withdrawals','restrict_outgoing_transfers','freeze_wallet')))
  ) THEN RAISE EXCEPTION 'operation restricted' USING ERRCODE = '42501'; END IF;

  IF p_type = 'deposit' THEN
    IF NOT v_wallet.deposits_enabled THEN RAISE EXCEPTION 'wallet deposits disabled' USING ERRCODE = '42501'; END IF;
    IF NOT (
      (v_user.vault_subscription_status = 'active'
       AND coalesce(v_user.vault_subscription_expires_at > now(), false))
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


-- Administrator review posts a balanced internal-ledger pair only after an
-- allowlisted administrator has passed the Worker-side transaction-PIN check.
CREATE OR REPLACE FUNCTION private.dutstar_admin_review_ledger_request_v1(
  p_actor_user_id text,
  p_request_id uuid,
  p_decision text,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_request record;
  v_transaction record;
  v_user record;
  v_wallet record;
  v_balance numeric := 0;
  v_reserved numeric := 0;
  v_request_status text;
  v_transaction_status public.bank_transaction_status;
BEGIN
  IF p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128
     OR p_request_id IS NULL OR p_decision NOT IN ('approve','reject')
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'invalid administrator ledger review' USING ERRCODE = '22023';
  END IF;

  SELECT id,transaction_id,reference,user_id,type,currency,amount_minor,status,created_at,
         saved_payment_method_id
    INTO v_request FROM public.bank_sandbox_requests
   WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ledger request not found' USING ERRCODE = 'P0002'; END IF;
  IF v_request.type NOT IN ('deposit','withdrawal') THEN
    RAISE EXCEPTION 'only deposit and withdrawal requests can be reviewed' USING ERRCODE = '22023';
  END IF;
  IF v_request.status NOT IN ('pending_review','pending_provider_setup') THEN
    RAISE EXCEPTION 'ledger request already reviewed' USING ERRCODE = '23505';
  END IF;

  SELECT id,to_wallet_id,from_wallet_id,description
    INTO v_transaction FROM public.bank_transactions
   WHERE id = v_request.transaction_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'request transaction not found' USING ERRCODE = 'P0002'; END IF;
  SELECT id,email,account_status,vault_subscription_status,vault_subscription_expires_at
    INTO v_user FROM public.bank_users WHERE id = v_request.user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'customer account not found' USING ERRCODE = 'P0002'; END IF;

  IF p_decision = 'approve' THEN
    IF v_user.account_status <> 'active' THEN
      RAISE EXCEPTION 'customer account restricted' USING ERRCODE = '42501';
    END IF;
    IF NOT (
      (v_user.vault_subscription_status = 'active'
       AND coalesce(v_user.vault_subscription_expires_at > now(), false))
      OR EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
                  WHERE e.user_id = v_user.id AND (e.expires_at IS NULL OR e.expires_at > now()))
    ) THEN RAISE EXCEPTION 'active private vault access required' USING ERRCODE = '42501'; END IF;
  END IF;

  IF v_request.type = 'deposit' THEN
    SELECT id,status,deposits_enabled,withdrawals_enabled
      INTO v_wallet FROM public.bank_wallets
     WHERE id = v_transaction.to_wallet_id AND user_id = v_user.id FOR UPDATE;
    IF NOT FOUND OR v_wallet.status <> 'active' THEN
      RAISE EXCEPTION 'deposit wallet unavailable' USING ERRCODE = 'P0002';
    END IF;
    IF p_decision = 'approve' AND NOT v_wallet.deposits_enabled THEN
      RAISE EXCEPTION 'wallet deposits disabled' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT id,status,deposits_enabled,withdrawals_enabled
      INTO v_wallet FROM public.bank_wallets
     WHERE id = v_transaction.from_wallet_id AND user_id = v_user.id FOR UPDATE;
    IF NOT FOUND OR v_wallet.status <> 'active' THEN
      RAISE EXCEPTION 'withdrawal wallet unavailable' USING ERRCODE = 'P0002';
    END IF;
    IF p_decision = 'approve' THEN
      IF NOT v_wallet.withdrawals_enabled THEN RAISE EXCEPTION 'wallet withdrawals disabled' USING ERRCODE = '42501'; END IF;
      IF v_request.saved_payment_method_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.bank_saved_payment_methods m
         WHERE m.id = v_request.saved_payment_method_id
           AND m.user_id = v_user.id AND m.deleted_at IS NULL
      ) THEN RAISE EXCEPTION 'withdrawal destination unavailable' USING ERRCODE = '22023'; END IF;
      SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)
        INTO v_balance FROM public.bank_ledger_entries WHERE wallet_id = v_wallet.id;
      SELECT coalesce(sum(q.amount_minor),0) INTO v_reserved
        FROM public.bank_sandbox_requests q
        JOIN public.bank_transactions t ON t.id=q.transaction_id
       WHERE q.user_id=v_user.id AND q.type='withdrawal'
         AND q.status IN ('pending_review','pending_provider_setup')
         AND t.from_wallet_id=v_wallet.id;
      IF v_balance < v_request.amount_minor OR v_balance < v_reserved THEN
        RAISE EXCEPTION 'reserved balance is no longer available' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  IF p_decision = 'approve' AND EXISTS (
    SELECT 1 FROM public.bank_restrictions r
     WHERE r.user_id=v_user.id
       AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id)
       AND r.status='active' AND r.effective_at <= now()
       AND (r.expires_at IS NULL OR r.expires_at > now())
       AND (r.restriction_type IN ('suspend_user','read_only','under_review','freeze_wallet')
         OR (v_request.type='deposit' AND r.restriction_type='restrict_deposits')
         OR (v_request.type='withdrawal' AND r.restriction_type IN ('restrict_withdrawals','restrict_outgoing_transfers')))
  ) THEN RAISE EXCEPTION 'operation restricted' USING ERRCODE = '42501'; END IF;

  IF p_decision = 'approve' THEN
    IF v_request.type = 'deposit' THEN
      INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
      VALUES
        (v_transaction.id,v_wallet.id,'wallet:'||v_wallet.id::text,v_request.currency,'credit',v_request.amount_minor),
        (v_transaction.id,NULL,'internal:deposit-clearing:'||v_request.currency::text,v_request.currency,'debit',v_request.amount_minor);
    ELSE
      INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
      VALUES
        (v_transaction.id,v_wallet.id,'wallet:'||v_wallet.id::text,v_request.currency,'debit',v_request.amount_minor),
        (v_transaction.id,NULL,'internal:withdrawal:'||v_request.currency::text,v_request.currency,'credit',v_request.amount_minor);
    END IF;
    v_request_status := 'approved';
    v_transaction_status := 'completed';
  ELSE
    v_request_status := 'rejected';
    v_transaction_status := 'failed';
  END IF;

  UPDATE public.bank_sandbox_requests SET status=v_request_status WHERE id=v_request.id;
  UPDATE public.bank_transactions SET status=v_transaction_status WHERE id=v_transaction.id;
  INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
  VALUES (p_actor_user_id,v_user.id,
    CASE WHEN p_decision='approve' THEN 'approve_ledger_request' ELSE 'reject_ledger_request' END,
    v_request.type::text||' '||v_request.reference||': '||p_decision||'. '||left(btrim(p_reason),400));
  INSERT INTO public.bank_notifications(user_id,category,title,body,reference)
  VALUES (v_user.id,'account',
    CASE WHEN p_decision='approve' THEN 'Request approved' ELSE 'Request declined' END,
    CASE WHEN p_decision='approve' AND v_request.type='deposit'
      THEN 'Your deposit request was approved and credited to your internal DUTSTAR ledger.'
      WHEN p_decision='approve'
      THEN 'Your withdrawal request was approved and recorded as an internal-ledger debit. No external payout was made.'
      ELSE 'Your '||v_request.type::text||' request was declined.' END,
    v_request.reference);

  RETURN jsonb_build_object(
    'id',v_request.id,'transactionId',v_transaction.id,'reference',v_request.reference,
    'userId',v_user.id,'email',v_user.email,'type',v_request.type,
    'currency',v_request.currency,'amountMinor',v_request.amount_minor::text,
    'description',v_transaction.description,'status',v_request_status,
    'createdAt',v_request.created_at
  );
END;
$function$;

-- Give the non-login admin function role only the columns and mutations
-- required for this one review workflow; it never receives broad table access.
GRANT SELECT (id,email,first_name,last_name,account_status,
              vault_subscription_status,vault_subscription_expires_at)
  ON public.bank_users TO dutstar_admin_fn;
GRANT SELECT (id,user_id,currency,status,deposits_enabled,withdrawals_enabled)
  ON public.bank_wallets TO dutstar_admin_fn;
GRANT SELECT (user_id,expires_at)
  ON public.bank_vault_admin_entitlements TO dutstar_admin_fn;
GRANT SELECT (id,user_id,deleted_at)
  ON public.bank_saved_payment_methods TO dutstar_admin_fn;
GRANT SELECT (user_id,wallet_id,restriction_type,status,effective_at,expires_at)
  ON public.bank_restrictions TO dutstar_admin_fn;
GRANT SELECT (wallet_id,side,amount_minor)
  ON public.bank_ledger_entries TO dutstar_admin_fn;
GRANT SELECT (from_wallet_id,to_wallet_id,from_user_id,to_user_id,initiated_by_user_id)
  ON public.bank_transactions TO dutstar_admin_fn;
GRANT SELECT (saved_payment_method_id)
  ON public.bank_sandbox_requests TO dutstar_admin_fn;

GRANT INSERT (transaction_id,wallet_id,account_code,currency,side,amount_minor)
  ON public.bank_ledger_entries TO dutstar_admin_fn;
GRANT UPDATE (updated_at) ON public.bank_wallets TO dutstar_admin_fn;
GRANT UPDATE (status) ON public.bank_transactions TO dutstar_admin_fn;
GRANT UPDATE (status) ON public.bank_sandbox_requests TO dutstar_admin_fn;
GRANT INSERT (actor_user_id,target_user_id,action,reason)
  ON public.bank_audit_logs TO dutstar_admin_fn;
GRANT INSERT (user_id,category,title,body,reference)
  ON public.bank_notifications TO dutstar_admin_fn;

ALTER TABLE public.bank_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_vault_admin_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_saved_payment_methods ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_sandbox_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dutstar_admin_fn_ledger_wallet_read ON public.bank_wallets;
CREATE POLICY dutstar_admin_fn_ledger_wallet_read ON public.bank_wallets
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_vault_entitlement_read ON public.bank_vault_admin_entitlements;
CREATE POLICY dutstar_admin_fn_ledger_vault_entitlement_read ON public.bank_vault_admin_entitlements
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_saved_method_read ON public.bank_saved_payment_methods;
CREATE POLICY dutstar_admin_fn_ledger_saved_method_read ON public.bank_saved_payment_methods
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_wallet_lock ON public.bank_wallets;
CREATE POLICY dutstar_admin_fn_ledger_wallet_lock ON public.bank_wallets
  FOR UPDATE TO dutstar_admin_fn USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_entry_insert ON public.bank_ledger_entries;
CREATE POLICY dutstar_admin_fn_ledger_entry_insert ON public.bank_ledger_entries
  FOR INSERT TO dutstar_admin_fn WITH CHECK (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_transaction_update ON public.bank_transactions;
CREATE POLICY dutstar_admin_fn_ledger_transaction_update ON public.bank_transactions
  FOR UPDATE TO dutstar_admin_fn USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_request_update ON public.bank_sandbox_requests;
CREATE POLICY dutstar_admin_fn_ledger_request_update ON public.bank_sandbox_requests
  FOR UPDATE TO dutstar_admin_fn USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_audit_insert ON public.bank_audit_logs;
CREATE POLICY dutstar_admin_fn_ledger_audit_insert ON public.bank_audit_logs
  FOR INSERT TO dutstar_admin_fn WITH CHECK (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_notification_insert ON public.bank_notifications;
CREATE POLICY dutstar_admin_fn_ledger_notification_insert ON public.bank_notifications
  FOR INSERT TO dutstar_admin_fn WITH CHECK (true);

-- Transfer ownership to the non-login function role, then lock down its ACL
-- while acting as that owner. The Worker connection can assume only
-- dutstar_admin_write after Clerk allowlisting and transaction-PIN verification.
GRANT dutstar_admin_fn TO postgres;
SET ROLE dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_review_ledger_request_v1(text,uuid,text,text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_review_ledger_request_v1(text,uuid,text,text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_review_ledger_request_v1(text,uuid,text,text)
  TO dutstar_admin_write;
RESET ROLE;
REVOKE dutstar_admin_fn FROM postgres;

COMMIT;
