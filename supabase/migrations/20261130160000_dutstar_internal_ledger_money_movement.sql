-- DUTSTAR internal-ledger money movement.
-- Customer transfers post two balanced wallet ledger lines in one transaction.
-- Customer deposit requests remain pending and never credit a wallet until
-- a separately authorized funding action posts a balanced ledger batch.
BEGIN;

CREATE OR REPLACE FUNCTION private.dutstar_customer_internal_transfer_v1(
  p_actor_user_id text,
  p_source_wallet_id uuid,
  p_recipient text,
  p_amount_minor bigint,
  p_idempotency_key text,
  p_description text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor_email text;
  v_actor_status text;
  v_transfer_access boolean;
  v_source_currency public.bank_currency_code;
  v_source_status text;
  v_source_enabled boolean;
  v_target_user_id text;
  v_target_status text;
  v_target_wallet_id uuid;
  v_target_enabled boolean;
  v_reference text;
  v_transaction_id uuid;
  v_batch_id uuid;
  v_balance bigint;
  v_reserved bigint;
  v_existing record;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_user_id IS DISTINCT FROM private.dutstar_current_clerk_user_id()
     OR p_source_wallet_id IS NULL
     OR p_recipient IS NULL OR length(btrim(p_recipient)) NOT BETWEEN 3 AND 254
     OR p_amount_minor IS NULL OR p_amount_minor <= 0
     OR p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) NOT BETWEEN 8 AND 128
     OR length(coalesce(p_description,'')) > 140
  THEN
    RAISE EXCEPTION 'Invalid internal transfer request' USING ERRCODE='22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_actor_user_id || ':' || p_idempotency_key, 0));

  SELECT t.id,t.reference,t.amount_minor,t.currency,t.from_wallet_id,t.to_user_id,t.to_wallet_id,t.type
    INTO v_existing
    FROM public.bank_transactions t WHERE t.idempotency_key=p_idempotency_key;
  IF FOUND THEN
    IF v_existing.type <> 'transfer'::public.bank_transaction_type
       OR v_existing.from_wallet_id <> p_source_wallet_id
       OR v_existing.amount_minor <> p_amount_minor
       OR NOT EXISTS (SELECT 1 FROM public.bank_users u WHERE u.id=v_existing.to_user_id
          AND (lower(u.email)=lower(btrim(p_recipient)) OR lower(u.customer_id)=lower(btrim(p_recipient))))
    THEN
      RAISE EXCEPTION 'Idempotency key already used for a different transaction' USING ERRCODE='23505';
    END IF;
    RETURN jsonb_build_object('success',true,'duplicate',true,'transactionId',v_existing.id,
      'reference',v_existing.reference,'status','completed','currency',v_existing.currency);
  END IF;

  SELECT u.email,u.account_status,u.transfer_access_granted
    INTO v_actor_email,v_actor_status,v_transfer_access
    FROM public.bank_users u WHERE u.id=p_actor_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer profile not found' USING ERRCODE='P0002'; END IF;
  IF v_actor_status <> 'active' OR NOT coalesce(v_transfer_access,false) THEN
    RAISE EXCEPTION 'Account is not eligible for internal transfers' USING ERRCODE='55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=p_actor_user_id AND r.status='active'
      AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
      AND r.restriction_type IN ('suspend_user','read_only','restrict_outgoing_transfers')
      AND r.wallet_id IS NULL
  ) THEN RAISE EXCEPTION 'Account restriction blocks outgoing transfers' USING ERRCODE='55000'; END IF;

  SELECT w.currency,w.status,w.transfers_enabled INTO v_source_currency,v_source_status,v_source_enabled
    FROM public.bank_wallets w WHERE w.id=p_source_wallet_id AND w.user_id=p_actor_user_id FOR UPDATE;
  IF NOT FOUND OR v_source_status <> 'active' OR NOT coalesce(v_source_enabled,false) THEN
    RAISE EXCEPTION 'Source wallet is unavailable for transfers' USING ERRCODE='55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=p_actor_user_id
      AND (r.wallet_id=p_source_wallet_id OR r.wallet_id IS NULL)
      AND r.status='active' AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
      AND r.restriction_type IN ('suspend_user','read_only','restrict_outgoing_transfers','freeze_wallet')
  ) THEN RAISE EXCEPTION 'Source wallet restriction blocks transfers' USING ERRCODE='55000'; END IF;

  SELECT u.id,u.account_status INTO v_target_user_id,v_target_status
    FROM public.bank_users u
   WHERE (lower(u.email)=lower(btrim(p_recipient)) OR lower(u.customer_id)=lower(btrim(p_recipient)))
     AND u.id <> p_actor_user_id
   LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'DUTSTAR recipient was not found' USING ERRCODE='P0002'; END IF;
  IF v_target_status <> 'active' THEN RAISE EXCEPTION 'Recipient account is not active' USING ERRCODE='55000'; END IF;

  SELECT w.id,w.deposits_enabled INTO v_target_wallet_id,v_target_enabled
    FROM public.bank_wallets w
   WHERE w.user_id=v_target_user_id AND w.currency=v_source_currency AND w.status='active'
   LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR NOT coalesce(v_target_enabled,false) THEN
    RAISE EXCEPTION 'Recipient has no eligible wallet in the source currency' USING ERRCODE='55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_target_user_id
      AND (r.wallet_id=v_target_wallet_id OR r.wallet_id IS NULL)
      AND r.status='active' AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
      AND r.restriction_type IN ('suspend_user','read_only','restrict_deposits','freeze_wallet')
  ) THEN RAISE EXCEPTION 'Recipient wallet cannot receive this transfer' USING ERRCODE='55000'; END IF;

  SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)::bigint
    INTO v_balance FROM public.bank_ledger_entries le WHERE le.wallet_id=p_source_wallet_id;
  SELECT coalesce(sum(q.amount_minor),0)::bigint INTO v_reserved
    FROM public.bank_sandbox_requests q
    JOIN public.bank_transactions t ON t.id=q.transaction_id
   WHERE q.user_id=p_actor_user_id AND q.type='withdrawal'
     AND t.from_wallet_id=p_source_wallet_id
     AND q.status IN ('pending_review','pending_provider_setup');
  IF v_balance - v_reserved < p_amount_minor THEN
    RAISE EXCEPTION 'Insufficient available balance' USING ERRCODE='22003';
  END IF;

  v_transaction_id := gen_random_uuid();
  v_reference := 'DUT-TRF-' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,16));
  INSERT INTO public.bank_transactions (
    id,reference,idempotency_key,initiated_by_user_id,from_user_id,to_user_id,
    from_wallet_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,
    counterparty,description,mode,receipt_template,transaction_date
  ) VALUES (
    v_transaction_id,v_reference,p_idempotency_key,p_actor_user_id,p_actor_user_id,v_target_user_id,
    p_source_wallet_id,v_target_wallet_id,'transfer','completed',v_source_currency,p_amount_minor,0,
    'DUTSTAR member transfer',coalesce(nullif(btrim(p_description),''),'Internal member-to-member transfer'),
    'internal_ledger','standard',current_date
  );

  INSERT INTO private.dutstar_ledger_posting_batches (
    transaction_id,idempotency_key,posting_type,status,actor_user_id,actor_email,
    actor_role,target_user_id,reason,metadata,posted_at
  ) VALUES (
    v_transaction_id,p_idempotency_key,'internal_transfer','draft',p_actor_user_id,
    lower(coalesce(v_actor_email,'')),'customer',v_target_user_id,
    'Internal member-to-member wallet transfer',
    jsonb_build_object('currency',v_source_currency,'amountMinor',p_amount_minor::text),NULL
  ) RETURNING id INTO v_batch_id;

  INSERT INTO public.bank_ledger_entries (
    transaction_id,wallet_id,account_code,currency,side,amount_minor,posting_batch_id
  ) VALUES
    (v_transaction_id,p_source_wallet_id,'LIABILITY_CUSTOMER_WALLET',v_source_currency,'debit',p_amount_minor,v_batch_id),
    (v_transaction_id,v_target_wallet_id,'LIABILITY_CUSTOMER_WALLET',v_source_currency,'credit',p_amount_minor,v_batch_id);

  UPDATE private.dutstar_ledger_posting_batches SET status='posted',posted_at=now() WHERE id=v_batch_id;
  RETURN jsonb_build_object('success',true,'duplicate',false,'transactionId',v_transaction_id,
    'reference',v_reference,'status','completed','currency',v_source_currency,
    'amountMinor',p_amount_minor::text,'postingBatchId',v_batch_id);
END;
$function$;

CREATE OR REPLACE FUNCTION private.dutstar_customer_deposit_request_v1(
  p_actor_user_id text,
  p_wallet_id uuid,
  p_amount_minor bigint,
  p_idempotency_key text,
  p_description text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_email text;
  v_account_status text;
  v_vault_status text;
  v_vault_expires timestamptz;
  v_admin_grant boolean;
  v_currency public.bank_currency_code;
  v_wallet_status text;
  v_deposits_enabled boolean;
  v_reference text;
  v_transaction_id uuid;
  v_existing record;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_user_id <> private.dutstar_current_clerk_user_id()
     OR p_wallet_id IS NULL OR p_amount_minor IS NULL OR p_amount_minor <= 0
     OR p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) NOT BETWEEN 8 AND 128
     OR length(coalesce(p_description,'')) > 140
  THEN RAISE EXCEPTION 'Invalid internal deposit request' USING ERRCODE='22023'; END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_actor_user_id || ':' || p_idempotency_key, 0));
  SELECT t.id,t.reference,t.amount_minor,t.currency,t.to_wallet_id,t.type,
         coalesce(s.status,'pending_review') AS request_status
    INTO v_existing
    FROM public.bank_transactions t
    LEFT JOIN public.bank_sandbox_requests s ON s.transaction_id=t.id
   WHERE t.idempotency_key=p_idempotency_key;
  IF FOUND THEN
    IF v_existing.type <> 'deposit_request'::public.bank_transaction_type
       OR v_existing.to_wallet_id <> p_wallet_id OR v_existing.amount_minor <> p_amount_minor
    THEN RAISE EXCEPTION 'Idempotency key already used for a different request' USING ERRCODE='23505'; END IF;
    RETURN jsonb_build_object('success',true,'duplicate',true,'transactionId',v_existing.id,
      'reference',v_existing.reference,'status',v_existing.request_status,'currency',v_existing.currency);
  END IF;

  SELECT u.email,u.account_status,u.vault_subscription_status,u.vault_subscription_expires_at,
    EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
      WHERE e.user_id=u.id AND (e.expires_at IS NULL OR e.expires_at > now()))
    INTO v_email,v_account_status,v_vault_status,v_vault_expires,v_admin_grant
    FROM public.bank_users u WHERE u.id=p_actor_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer profile not found' USING ERRCODE='P0002'; END IF;
  IF v_account_status <> 'active' THEN RAISE EXCEPTION 'Account is not active' USING ERRCODE='55000'; END IF;
  IF NOT (v_admin_grant OR (v_vault_status='active' AND (v_vault_expires IS NULL OR v_vault_expires > now()))) THEN
    RAISE EXCEPTION 'Active Private Vault access is required' USING ERRCODE='55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=p_actor_user_id AND r.status='active'
      AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
      AND r.restriction_type IN ('suspend_user','read_only','restrict_deposits')
      AND r.wallet_id IS NULL
  ) THEN RAISE EXCEPTION 'Account restriction blocks deposits' USING ERRCODE='55000'; END IF;

  SELECT w.currency,w.status,w.deposits_enabled INTO v_currency,v_wallet_status,v_deposits_enabled
    FROM public.bank_wallets w WHERE w.id=p_wallet_id AND w.user_id=p_actor_user_id FOR UPDATE;
  IF NOT FOUND OR v_wallet_status <> 'active' OR NOT coalesce(v_deposits_enabled,false) THEN
    RAISE EXCEPTION 'Wallet is unavailable for deposits' USING ERRCODE='55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=p_actor_user_id
      AND (r.wallet_id=p_wallet_id OR r.wallet_id IS NULL)
      AND r.status='active' AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
      AND r.restriction_type IN ('suspend_user','read_only','restrict_deposits','freeze_wallet')
  ) THEN RAISE EXCEPTION 'Wallet restriction blocks deposits' USING ERRCODE='55000'; END IF;

  v_transaction_id := gen_random_uuid();
  v_reference := 'DUT-DEP-' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,16));
  INSERT INTO public.bank_transactions (
    id,reference,idempotency_key,initiated_by_user_id,to_user_id,to_wallet_id,
    type,status,currency,amount_minor,fee_minor,counterparty,description,mode,receipt_template,transaction_date
  ) VALUES (
    v_transaction_id,v_reference,p_idempotency_key,p_actor_user_id,p_actor_user_id,p_wallet_id,
    'deposit_request','pending',v_currency,p_amount_minor,0,'DUTSTAR Internal Deposit Request',
    coalesce(nullif(btrim(p_description),''),'Internal ledger deposit request'),
    'internal_ledger','standard',current_date
  );
  INSERT INTO public.bank_sandbox_requests (
    user_id,transaction_id,reference,idempotency_key,type,currency,amount_minor,status
  ) VALUES (
    p_actor_user_id,v_transaction_id,v_reference,p_idempotency_key,'deposit',v_currency,
    p_amount_minor,'pending_review'
  );
  RETURN jsonb_build_object('success',true,'duplicate',false,'transactionId',v_transaction_id,
    'reference',v_reference,'status','pending_review','currency',v_currency,'amountMinor',p_amount_minor::text,
    'message','Deposit request submitted for internal review; no wallet credit has been posted.');
END;
$function$;

ALTER FUNCTION private.dutstar_customer_internal_transfer_v1(text,uuid,text,bigint,text,text) OWNER TO postgres;
ALTER FUNCTION private.dutstar_customer_deposit_request_v1(text,uuid,bigint,text,text) OWNER TO postgres;

REVOKE ALL ON FUNCTION private.dutstar_customer_internal_transfer_v1(text,uuid,text,bigint,text,text)
  FROM PUBLIC,anon,authenticated,dutstar_admin_read,dutstar_admin_fn,dutstar_admin_write;
REVOKE ALL ON FUNCTION private.dutstar_customer_deposit_request_v1(text,uuid,bigint,text,text)
  FROM PUBLIC,anon,authenticated,dutstar_admin_read,dutstar_admin_fn,dutstar_admin_write;
GRANT EXECUTE ON FUNCTION private.dutstar_customer_internal_transfer_v1(text,uuid,text,bigint,text,text) TO dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_customer_deposit_request_v1(text,uuid,bigint,text,text) TO dutstar_api;


-- Read-only deposit review queue for administrators with funding-review scope.
CREATE OR REPLACE FUNCTION private.dutstar_admin_deposit_queue_read_v1()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT jsonb_build_object(
    'items', coalesce(jsonb_agg(jsonb_build_object(
      'id',s.id,'transactionId',t.id,'reference',s.reference,'userId',s.user_id,
      'memberName',coalesce(nullif(btrim(concat_ws(' ',u.first_name,u.last_name)),''),'DUTSTAR member'),
      'email',u.email,'currency',s.currency::text,
      'amount',to_char(s.amount_minor / 100.0,'FM999999999999990.00'),
      'description',coalesce(t.description,''),'status',s.status,'createdAt',s.created_at
    ) ORDER BY s.created_at DESC),'[]'::jsonb)
  )
  FROM (
    SELECT id,transaction_id,reference,user_id,currency,amount_minor,status,created_at
      FROM public.bank_sandbox_requests
     WHERE type='deposit' AND status='pending_review'
     ORDER BY created_at DESC
     LIMIT 100
  ) s
  JOIN public.bank_transactions t ON t.id=s.transaction_id
  JOIN public.bank_users u ON u.id=s.user_id;
$function$;

ALTER FUNCTION private.dutstar_admin_deposit_queue_read_v1() OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_deposit_queue_read_v1()
  FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_fn,dutstar_admin_write;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_deposit_queue_read_v1() TO dutstar_admin_read;

ALTER TABLE private.dutstar_admin_financial_action_audit
  DROP CONSTRAINT IF EXISTS dutstar_admin_financial_action_audit_action_check;
ALTER TABLE private.dutstar_admin_financial_action_audit
  ADD CONSTRAINT dutstar_admin_financial_action_audit_action_check
  CHECK (action IN (
    'withdrawal_processed','transfer_executed','account_adjusted',
    'ledger_reversed','opening_balance_imported','admin_credit_issued','deposit_rejected'
  ));

-- Deposit approval posts the customer-requested credit only after a finance
-- administrator or super administrator approves it. Rejection posts no ledger.
CREATE OR REPLACE FUNCTION private.dutstar_admin_review_deposit_v1(
  p_action text,
  p_actor_user_id text,
  p_actor_email text,
  p_actor_role text,
  p_request_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_request record;
  v_user_status text;
  v_wallet_status text;
  v_currency public.bank_currency_code;
  v_deposits_enabled boolean;
  v_balance_before bigint;
  v_balance_after bigint;
  v_batch_id uuid;
  v_batch_key text;
  v_account_code text := 'EQUITY_ADMIN_ADJUSTMENT';
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('approve','reject')
     OR p_actor_user_id IS NULL OR length(btrim(p_actor_user_id)) NOT BETWEEN 1 AND 128
     OR p_actor_email IS NULL OR length(btrim(p_actor_email)) NOT BETWEEN 3 AND 254
     OR p_actor_role IS NULL OR p_actor_role NOT IN ('super_administrator','finance_administrator')
     OR p_request_id IS NULL
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 8 AND 1000
  THEN RAISE EXCEPTION 'Invalid deposit review request' USING ERRCODE='22023'; END IF;

  IF NOT EXISTS (SELECT 1 FROM public.bank_users u WHERE u.id=p_actor_user_id) THEN
    RAISE EXCEPTION 'Administrator profile not found' USING ERRCODE='23503';
  END IF;

  SELECT s.id,s.user_id,s.transaction_id,s.reference,s.idempotency_key,s.currency,s.amount_minor,s.status,
         t.to_wallet_id,t.status AS transaction_status
    INTO v_request
    FROM public.bank_sandbox_requests s
    JOIN public.bank_transactions t ON t.id=s.transaction_id
   WHERE s.id=p_request_id AND s.type='deposit'
   FOR UPDATE OF s,t;
  IF NOT FOUND THEN RAISE EXCEPTION 'Deposit request not found' USING ERRCODE='P0002'; END IF;

  IF p_actor_user_id = v_request.user_id THEN
    RAISE EXCEPTION 'An administrator cannot review their own deposit request' USING ERRCODE='55000';
  END IF;

  IF v_request.status IN ('approved','rejected') THEN
    IF (v_request.status='approved' AND p_action='approve') OR
       (v_request.status='rejected' AND p_action='reject') THEN
      RETURN jsonb_build_object('success',true,'duplicate',true,'requestId',v_request.id,
        'transactionId',v_request.transaction_id,'reference',v_request.reference,'status',v_request.status);
    END IF;
    RAISE EXCEPTION 'Deposit request has already been decided' USING ERRCODE='23505';
  END IF;
  IF v_request.status <> 'pending_review' THEN
    RAISE EXCEPTION 'Deposit request is not awaiting review' USING ERRCODE='55000';
  END IF;

  IF p_action='reject' THEN
    UPDATE public.bank_sandbox_requests SET status='rejected' WHERE id=v_request.id;
    UPDATE public.bank_transactions SET status='rejected' WHERE id=v_request.transaction_id;
    INSERT INTO private.dutstar_admin_financial_action_audit (
      actor_user_id,actor_email,actor_role,action,target_user_id,target_wallet_id,
      transaction_id,posting_batch_id,reason,before_state,after_state,correlation_id
    ) VALUES (
      p_actor_user_id,lower(btrim(p_actor_email)),p_actor_role,'deposit_rejected',
      v_request.user_id,v_request.to_wallet_id,v_request.transaction_id,NULL,btrim(p_reason),
      jsonb_build_object('depositRequestStatus','pending_review'),
      jsonb_build_object('depositRequestStatus','rejected'),v_request.idempotency_key
    );
    RETURN jsonb_build_object('success',true,'duplicate',false,'requestId',v_request.id,
      'transactionId',v_request.transaction_id,'reference',v_request.reference,'status','rejected');
  END IF;

  SELECT u.account_status INTO v_user_status FROM public.bank_users u
   WHERE u.id=v_request.user_id FOR UPDATE;
  IF NOT FOUND OR v_user_status <> 'active' THEN
    RAISE EXCEPTION 'Customer account is not active' USING ERRCODE='55000';
  END IF;
  SELECT w.status,w.currency,w.deposits_enabled INTO v_wallet_status,v_currency,v_deposits_enabled
    FROM public.bank_wallets w WHERE w.id=v_request.to_wallet_id AND w.user_id=v_request.user_id FOR UPDATE;
  IF NOT FOUND OR v_wallet_status <> 'active' OR NOT coalesce(v_deposits_enabled,false)
     OR v_currency <> v_request.currency THEN
    RAISE EXCEPTION 'Customer wallet is no longer eligible for deposit credit' USING ERRCODE='55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_request.user_id
      AND (r.wallet_id=v_request.to_wallet_id OR r.wallet_id IS NULL)
      AND r.status='active' AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
      AND r.restriction_type IN ('suspend_user','read_only','restrict_deposits','freeze_wallet')
  ) THEN RAISE EXCEPTION 'Active restriction blocks deposit credit' USING ERRCODE='55000'; END IF;
  IF NOT EXISTS (SELECT 1 FROM private.dutstar_ledger_accounts a WHERE a.account_code=v_account_code AND a.is_active) THEN
    RAISE EXCEPTION 'Deposit credit balancing account is unavailable' USING ERRCODE='55000';
  END IF;

  SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)::bigint
    INTO v_balance_before FROM public.bank_ledger_entries le WHERE le.wallet_id=v_request.to_wallet_id;
  v_batch_key := left('DUTSTAR-DEP-APPROVAL:' || v_request.idempotency_key,128);
  INSERT INTO private.dutstar_ledger_posting_batches (
    transaction_id,idempotency_key,posting_type,status,actor_user_id,actor_email,actor_role,
    target_user_id,reason,metadata,posted_at
  ) VALUES (
    v_request.transaction_id,v_batch_key,'admin_adjustment','draft',p_actor_user_id,
    lower(btrim(p_actor_email)),p_actor_role,v_request.user_id,btrim(p_reason),
    jsonb_build_object('depositRequestId',v_request.id,'sourceAccount',v_account_code,
      'amountMinor',v_request.amount_minor::text),NULL
  ) RETURNING id INTO v_batch_id;

  INSERT INTO public.bank_ledger_entries (
    transaction_id,wallet_id,account_code,currency,side,amount_minor,posting_batch_id
  ) VALUES
    (v_request.transaction_id,v_request.to_wallet_id,'LIABILITY_CUSTOMER_WALLET',v_currency,'credit',v_request.amount_minor,v_batch_id),
    (v_request.transaction_id,NULL,v_account_code,v_currency,'debit',v_request.amount_minor,v_batch_id);

  UPDATE private.dutstar_ledger_posting_batches SET status='posted',posted_at=now() WHERE id=v_batch_id;
  UPDATE public.bank_sandbox_requests SET status='approved' WHERE id=v_request.id;
  UPDATE public.bank_transactions SET status='completed' WHERE id=v_request.transaction_id;
  v_balance_after := v_balance_before + v_request.amount_minor;

  INSERT INTO private.dutstar_admin_financial_action_audit (
    actor_user_id,actor_email,actor_role,action,target_user_id,target_wallet_id,
    transaction_id,posting_batch_id,reason,before_state,after_state,correlation_id
  ) VALUES (
    p_actor_user_id,lower(btrim(p_actor_email)),p_actor_role,'admin_credit_issued',
    v_request.user_id,v_request.to_wallet_id,v_request.transaction_id,v_batch_id,btrim(p_reason),
    jsonb_build_object('walletBalanceMinor',v_balance_before::text,'depositRequestStatus','pending_review'),
    jsonb_build_object('walletBalanceMinor',v_balance_after::text,'depositRequestStatus','approved',
      'sourceAccount',v_account_code,'amountMinor',v_request.amount_minor::text),v_batch_key
  );

  RETURN jsonb_build_object('success',true,'duplicate',false,'requestId',v_request.id,
    'transactionId',v_request.transaction_id,'reference',v_request.reference,'status','approved',
    'walletBalanceMinor',v_balance_after::text,'postingBatchId',v_batch_id);
END;
$function$;

ALTER FUNCTION private.dutstar_admin_review_deposit_v1(text,text,text,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dutstar_admin_review_deposit_v1(text,text,text,text,uuid,text)
  FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read,dutstar_admin_fn;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_review_deposit_v1(text,text,text,text,uuid,text)
  TO dutstar_admin_write;

COMMIT;
