-- DUTSTAR controlled admin-issued wallet credit.
-- No customer wallet is debited. The balancing entry is posted to the
-- dedicated EQUITY_ADMIN_ADJUSTMENT source account.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dutstar_admin_write') THEN
    CREATE ROLE dutstar_admin_write NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
END;
$$;

GRANT dutstar_admin_write TO postgres;
GRANT USAGE ON SCHEMA private TO dutstar_admin_write;

ALTER TABLE private.dutstar_admin_financial_action_audit
  DROP CONSTRAINT IF EXISTS dutstar_admin_financial_action_audit_action_check;
ALTER TABLE private.dutstar_admin_financial_action_audit
  ADD CONSTRAINT dutstar_admin_financial_action_audit_action_check
  CHECK (action IN (
    'withdrawal_processed','transfer_executed','account_adjusted',
    'ledger_reversed','opening_balance_imported','admin_credit_issued'
  ));

CREATE OR REPLACE FUNCTION private.dutstar_issue_admin_credit_v1(
  p_actor_user_id text,
  p_actor_email text,
  p_actor_role text,
  p_target_user_id text,
  p_target_wallet_id uuid,
  p_amount_minor bigint,
  p_currency public.bank_currency_code,
  p_reason text,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_target_status text;
  v_wallet_status text;
  v_wallet_currency public.bank_currency_code;
  v_existing record;
  v_limit_text text;
  v_limit numeric;
  v_transaction_id uuid;
  v_reference text;
  v_batch_id uuid;
  v_balance_before bigint;
  v_balance_after bigint;
BEGIN
  IF p_actor_user_id IS NULL OR length(btrim(p_actor_user_id)) NOT BETWEEN 1 AND 128
     OR p_target_user_id IS NULL OR length(btrim(p_target_user_id)) NOT BETWEEN 1 AND 128
     OR p_actor_email IS NULL OR length(btrim(p_actor_email)) NOT BETWEEN 3 AND 254
     OR p_actor_role IS NULL OR p_actor_role NOT IN ('super_administrator','finance_administrator')
     OR p_currency IS NULL
     OR p_target_wallet_id IS NULL
     OR p_amount_minor IS NULL OR p_amount_minor <= 0
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 8 AND 1000
     OR p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) NOT BETWEEN 8 AND 128
  THEN
    RAISE EXCEPTION 'Invalid admin credit request' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.bank_users u WHERE u.id = p_actor_user_id) THEN
    RAISE EXCEPTION 'Admin identity has no bank operator profile' USING ERRCODE = '23503';
  END IF;

  SELECT t.id,t.reference,t.amount_minor,t.currency,t.to_user_id,t.to_wallet_id,t.type
    INTO v_existing
    FROM public.bank_transactions t
   WHERE t.idempotency_key = p_idempotency_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.type <> 'admin_funding'::public.bank_transaction_type
       OR v_existing.to_user_id <> p_target_user_id
       OR v_existing.to_wallet_id <> p_target_wallet_id
       OR v_existing.amount_minor <> p_amount_minor
       OR v_existing.currency <> p_currency
    THEN
      RAISE EXCEPTION 'Idempotency key was already used for a different operation'
        USING ERRCODE = '23505';
    END IF;
    SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)::bigint
      INTO v_balance_after
      FROM public.bank_ledger_entries le
     WHERE le.wallet_id = p_target_wallet_id;
    RETURN jsonb_build_object(
      'success',true,'duplicate',true,'transactionId',v_existing.id,
      'reference',v_existing.reference,'walletBalanceMinor',v_balance_after::text
    );
  END IF;

  SELECT u.account_status INTO v_target_status
    FROM public.bank_users u WHERE u.id = p_target_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target member not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_target_status <> 'active' THEN
    RAISE EXCEPTION 'Target member account is not active' USING ERRCODE = '55000';
  END IF;

  SELECT w.status,w.currency INTO v_wallet_status,v_wallet_currency
    FROM public.bank_wallets w
   WHERE w.id = p_target_wallet_id AND w.user_id = p_target_user_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target wallet not found for member' USING ERRCODE = 'P0002';
  END IF;
  IF v_wallet_status <> 'active' OR v_wallet_currency <> p_currency THEN
    RAISE EXCEPTION 'Target wallet is not active or currency does not match' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.bank_restrictions r
     WHERE r.user_id = p_target_user_id
       AND (r.wallet_id = p_target_wallet_id OR r.wallet_id IS NULL)
       AND r.restriction_type = 'freeze_wallet'
       AND r.status = 'active'
       AND r.effective_at <= now()
       AND (r.expires_at IS NULL OR r.expires_at > now())
  ) THEN
    RAISE EXCEPTION 'Target wallet is frozen by an active restriction' USING ERRCODE = '55000';
  END IF;

  SELECT s.funding_limit INTO v_limit_text
    FROM public.bank_admin_settings s WHERE s.id = 'operations';
  IF v_limit_text IS NULL OR v_limit_text !~ '^[0-9]+([.][0-9]{1,2})?$' THEN
    RAISE EXCEPTION 'Admin funding limit is not configured safely' USING ERRCODE = '55000';
  END IF;
  v_limit := v_limit_text::numeric;
  IF v_limit <= 0 THEN
    RAISE EXCEPTION 'Admin funding limit is not positive' USING ERRCODE = '55000';
  END IF;
  IF p_amount_minor::numeric > v_limit * 100 THEN
    RAISE EXCEPTION 'Admin funding limit exceeded' USING ERRCODE = '22003';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM private.dutstar_ledger_accounts a
     WHERE a.account_code = 'EQUITY_ADMIN_ADJUSTMENT' AND a.is_active
  ) THEN
    RAISE EXCEPTION 'Admin issuance source account is unavailable' USING ERRCODE = '55000';
  END IF;

  SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)::bigint
    INTO v_balance_before
    FROM public.bank_ledger_entries le
   WHERE le.wallet_id = p_target_wallet_id;

  v_transaction_id := gen_random_uuid();
  v_reference := 'DUT-ADM-' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,16));

  INSERT INTO public.bank_transactions (
    id,reference,idempotency_key,initiated_by_user_id,to_user_id,to_wallet_id,
    type,status,currency,amount_minor,fee_minor,counterparty,description,
    admin_reference,admin_notes,mode,receipt_template,transaction_date
  ) VALUES (
    v_transaction_id,v_reference,p_idempotency_key,p_actor_user_id,p_target_user_id,
    p_target_wallet_id,'admin_funding','completed',p_currency,p_amount_minor,0,
    'DUTSTAR Admin Issuance','Admin-issued wallet credit: ' || btrim(p_reason),
    v_reference,btrim(p_reason),'admin_issuance','standard',current_date
  );

  INSERT INTO private.dutstar_ledger_posting_batches (
    transaction_id,idempotency_key,posting_type,status,actor_user_id,actor_email,
    actor_role,target_user_id,reason,metadata,posted_at
  ) VALUES (
    v_transaction_id,p_idempotency_key,'admin_adjustment','draft',p_actor_user_id,
    lower(btrim(p_actor_email)),p_actor_role,p_target_user_id,btrim(p_reason),
    jsonb_build_object('sourceAccount','EQUITY_ADMIN_ADJUSTMENT','issuance',true),
    NULL
  ) RETURNING id INTO v_batch_id;

  INSERT INTO public.bank_ledger_entries (
    transaction_id,wallet_id,account_code,currency,side,amount_minor,posting_batch_id
  ) VALUES
    (v_transaction_id,p_target_wallet_id,'LIABILITY_CUSTOMER_WALLET',p_currency,'credit',p_amount_minor,v_batch_id),
    (v_transaction_id,NULL,'EQUITY_ADMIN_ADJUSTMENT',p_currency,'debit',p_amount_minor,v_batch_id);

  UPDATE private.dutstar_ledger_posting_batches
     SET status='posted',posted_at=now()
   WHERE id=v_batch_id;

  v_balance_after := v_balance_before + p_amount_minor;

  INSERT INTO private.dutstar_admin_financial_action_audit (
    actor_user_id,actor_email,actor_role,action,target_user_id,target_wallet_id,
    transaction_id,posting_batch_id,reason,before_state,after_state,correlation_id
  ) VALUES (
    p_actor_user_id,lower(btrim(p_actor_email)),p_actor_role,'admin_credit_issued',
    p_target_user_id,p_target_wallet_id,v_transaction_id,v_batch_id,btrim(p_reason),
    jsonb_build_object('walletBalanceMinor',v_balance_before::text),
    jsonb_build_object('walletBalanceMinor',v_balance_after::text,
      'sourceAccount','EQUITY_ADMIN_ADJUSTMENT','amountMinor',p_amount_minor::text),
    p_idempotency_key
  );

  RETURN jsonb_build_object(
    'success',true,'duplicate',false,'transactionId',v_transaction_id,
    'reference',v_reference,'walletBalanceMinor',v_balance_after::text,
    'postingBatchId',v_batch_id,'sourceAccount','EQUITY_ADMIN_ADJUSTMENT'
  );
END;
$function$;

ALTER FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) OWNER TO postgres;

REVOKE ALL ON FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read,dutstar_admin_fn;

GRANT EXECUTE ON FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) TO dutstar_admin_write;

COMMIT;
 THEN
    RAISE EXCEPTION 'Admin funding limit is not configured safely' USING ERRCODE = '55000';
  END IF;
  v_limit := v_limit_text::numeric;
  IF p_amount_minor::numeric > v_limit * 100 THEN
    RAISE EXCEPTION 'Admin funding limit exceeded' USING ERRCODE = '22003';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM private.dutstar_ledger_accounts a
     WHERE a.account_code = 'EQUITY_ADMIN_ADJUSTMENT' AND a.is_active
  ) THEN
    RAISE EXCEPTION 'Admin issuance source account is unavailable' USING ERRCODE = '55000';
  END IF;

  SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)::bigint
    INTO v_balance_before
    FROM public.bank_ledger_entries le
   WHERE le.wallet_id = p_target_wallet_id;

  v_transaction_id := gen_random_uuid();
  v_reference := 'DUT-ADM-' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,16));

  INSERT INTO public.bank_transactions (
    id,reference,idempotency_key,initiated_by_user_id,to_user_id,to_wallet_id,
    type,status,currency,amount_minor,fee_minor,counterparty,description,
    admin_reference,admin_notes,mode,receipt_template,transaction_date
  ) VALUES (
    v_transaction_id,v_reference,p_idempotency_key,p_actor_user_id,p_target_user_id,
    p_target_wallet_id,'admin_funding','completed',p_currency,p_amount_minor,0,
    'DUTSTAR Admin Issuance','Admin-issued wallet credit: ' || btrim(p_reason),
    v_reference,btrim(p_reason),'admin_issuance','standard',current_date
  );

  INSERT INTO private.dutstar_ledger_posting_batches (
    transaction_id,idempotency_key,posting_type,status,actor_user_id,actor_email,
    actor_role,target_user_id,reason,metadata,posted_at
  ) VALUES (
    v_transaction_id,p_idempotency_key,'admin_adjustment','draft',p_actor_user_id,
    lower(btrim(p_actor_email)),p_actor_role,p_target_user_id,btrim(p_reason),
    jsonb_build_object('sourceAccount','EQUITY_ADMIN_ADJUSTMENT','issuance',true),
    NULL
  ) RETURNING id INTO v_batch_id;

  INSERT INTO public.bank_ledger_entries (
    transaction_id,wallet_id,account_code,currency,side,amount_minor,posting_batch_id
  ) VALUES
    (v_transaction_id,p_target_wallet_id,'LIABILITY_CUSTOMER_WALLET',p_currency,'credit',p_amount_minor,v_batch_id),
    (v_transaction_id,NULL,'EQUITY_ADMIN_ADJUSTMENT',p_currency,'debit',p_amount_minor,v_batch_id);

  UPDATE private.dutstar_ledger_posting_batches
     SET status='posted',posted_at=now()
   WHERE id=v_batch_id;

  v_balance_after := v_balance_before + p_amount_minor;

  INSERT INTO private.dutstar_admin_financial_action_audit (
    actor_user_id,actor_email,actor_role,action,target_user_id,target_wallet_id,
    transaction_id,posting_batch_id,reason,before_state,after_state,correlation_id
  ) VALUES (
    p_actor_user_id,lower(btrim(p_actor_email)),p_actor_role,'admin_credit_issued',
    p_target_user_id,p_target_wallet_id,v_transaction_id,v_batch_id,btrim(p_reason),
    jsonb_build_object('walletBalanceMinor',v_balance_before::text),
    jsonb_build_object('walletBalanceMinor',v_balance_after::text,
      'sourceAccount','EQUITY_ADMIN_ADJUSTMENT','amountMinor',p_amount_minor::text),
    p_idempotency_key
  );

  RETURN jsonb_build_object(
    'success',true,'duplicate',false,'transactionId',v_transaction_id,
    'reference',v_reference,'walletBalanceMinor',v_balance_after::text,
    'postingBatchId',v_batch_id,'sourceAccount','EQUITY_ADMIN_ADJUSTMENT'
  );
END;
$function$;

ALTER FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) OWNER TO postgres;

REVOKE ALL ON FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read,dutstar_admin_fn;

GRANT EXECUTE ON FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) TO dutstar_admin_write;

COMMIT;
 THEN
    RAISE EXCEPTION 'Admin funding limit is not configured safely' USING ERRCODE = '55000';
  END IF;
  v_limit := v_limit_text::numeric;
  IF v_limit <= 0 THEN
    RAISE EXCEPTION 'Admin funding limit is not positive' USING ERRCODE = '55000';
  END IF;
  IF p_amount_minor::numeric > v_limit * 100 THEN
    RAISE EXCEPTION 'Admin funding limit exceeded' USING ERRCODE = '22003';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM private.dutstar_ledger_accounts a
     WHERE a.account_code = 'EQUITY_ADMIN_ADJUSTMENT' AND a.is_active
  ) THEN
    RAISE EXCEPTION 'Admin issuance source account is unavailable' USING ERRCODE = '55000';
  END IF;

  SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)::bigint
    INTO v_balance_before
    FROM public.bank_ledger_entries le
   WHERE le.wallet_id = p_target_wallet_id;

  v_transaction_id := gen_random_uuid();
  v_reference := 'DUT-ADM-' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,16));

  INSERT INTO public.bank_transactions (
    id,reference,idempotency_key,initiated_by_user_id,to_user_id,to_wallet_id,
    type,status,currency,amount_minor,fee_minor,counterparty,description,
    admin_reference,admin_notes,mode,receipt_template,transaction_date
  ) VALUES (
    v_transaction_id,v_reference,p_idempotency_key,p_actor_user_id,p_target_user_id,
    p_target_wallet_id,'admin_funding','completed',p_currency,p_amount_minor,0,
    'DUTSTAR Admin Issuance','Admin-issued wallet credit: ' || btrim(p_reason),
    v_reference,btrim(p_reason),'admin_issuance','standard',current_date
  );

  INSERT INTO private.dutstar_ledger_posting_batches (
    transaction_id,idempotency_key,posting_type,status,actor_user_id,actor_email,
    actor_role,target_user_id,reason,metadata,posted_at
  ) VALUES (
    v_transaction_id,p_idempotency_key,'admin_adjustment','draft',p_actor_user_id,
    lower(btrim(p_actor_email)),p_actor_role,p_target_user_id,btrim(p_reason),
    jsonb_build_object('sourceAccount','EQUITY_ADMIN_ADJUSTMENT','issuance',true),
    NULL
  ) RETURNING id INTO v_batch_id;

  INSERT INTO public.bank_ledger_entries (
    transaction_id,wallet_id,account_code,currency,side,amount_minor,posting_batch_id
  ) VALUES
    (v_transaction_id,p_target_wallet_id,'LIABILITY_CUSTOMER_WALLET',p_currency,'credit',p_amount_minor,v_batch_id),
    (v_transaction_id,NULL,'EQUITY_ADMIN_ADJUSTMENT',p_currency,'debit',p_amount_minor,v_batch_id);

  UPDATE private.dutstar_ledger_posting_batches
     SET status='posted',posted_at=now()
   WHERE id=v_batch_id;

  v_balance_after := v_balance_before + p_amount_minor;

  INSERT INTO private.dutstar_admin_financial_action_audit (
    actor_user_id,actor_email,actor_role,action,target_user_id,target_wallet_id,
    transaction_id,posting_batch_id,reason,before_state,after_state,correlation_id
  ) VALUES (
    p_actor_user_id,lower(btrim(p_actor_email)),p_actor_role,'admin_credit_issued',
    p_target_user_id,p_target_wallet_id,v_transaction_id,v_batch_id,btrim(p_reason),
    jsonb_build_object('walletBalanceMinor',v_balance_before::text),
    jsonb_build_object('walletBalanceMinor',v_balance_after::text,
      'sourceAccount','EQUITY_ADMIN_ADJUSTMENT','amountMinor',p_amount_minor::text),
    p_idempotency_key
  );

  RETURN jsonb_build_object(
    'success',true,'duplicate',false,'transactionId',v_transaction_id,
    'reference',v_reference,'walletBalanceMinor',v_balance_after::text,
    'postingBatchId',v_batch_id,'sourceAccount','EQUITY_ADMIN_ADJUSTMENT'
  );
END;
$function$;

ALTER FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) OWNER TO postgres;

REVOKE ALL ON FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read,dutstar_admin_fn;

GRANT EXECUTE ON FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) TO dutstar_admin_write;

COMMIT;
 THEN
    RAISE EXCEPTION 'Admin funding limit is not configured safely' USING ERRCODE = '55000';
  END IF;
  v_limit := v_limit_text::numeric;
  IF p_amount_minor::numeric > v_limit * 100 THEN
    RAISE EXCEPTION 'Admin funding limit exceeded' USING ERRCODE = '22003';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM private.dutstar_ledger_accounts a
     WHERE a.account_code = 'EQUITY_ADMIN_ADJUSTMENT' AND a.is_active
  ) THEN
    RAISE EXCEPTION 'Admin issuance source account is unavailable' USING ERRCODE = '55000';
  END IF;

  SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)::bigint
    INTO v_balance_before
    FROM public.bank_ledger_entries le
   WHERE le.wallet_id = p_target_wallet_id;

  v_transaction_id := gen_random_uuid();
  v_reference := 'DUT-ADM-' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,16));

  INSERT INTO public.bank_transactions (
    id,reference,idempotency_key,initiated_by_user_id,to_user_id,to_wallet_id,
    type,status,currency,amount_minor,fee_minor,counterparty,description,
    admin_reference,admin_notes,mode,receipt_template,transaction_date
  ) VALUES (
    v_transaction_id,v_reference,p_idempotency_key,p_actor_user_id,p_target_user_id,
    p_target_wallet_id,'admin_funding','completed',p_currency,p_amount_minor,0,
    'DUTSTAR Admin Issuance','Admin-issued wallet credit: ' || btrim(p_reason),
    v_reference,btrim(p_reason),'admin_issuance','standard',current_date
  );

  INSERT INTO private.dutstar_ledger_posting_batches (
    transaction_id,idempotency_key,posting_type,status,actor_user_id,actor_email,
    actor_role,target_user_id,reason,metadata,posted_at
  ) VALUES (
    v_transaction_id,p_idempotency_key,'admin_adjustment','draft',p_actor_user_id,
    lower(btrim(p_actor_email)),p_actor_role,p_target_user_id,btrim(p_reason),
    jsonb_build_object('sourceAccount','EQUITY_ADMIN_ADJUSTMENT','issuance',true),
    NULL
  ) RETURNING id INTO v_batch_id;

  INSERT INTO public.bank_ledger_entries (
    transaction_id,wallet_id,account_code,currency,side,amount_minor,posting_batch_id
  ) VALUES
    (v_transaction_id,p_target_wallet_id,'LIABILITY_CUSTOMER_WALLET',p_currency,'credit',p_amount_minor,v_batch_id),
    (v_transaction_id,NULL,'EQUITY_ADMIN_ADJUSTMENT',p_currency,'debit',p_amount_minor,v_batch_id);

  UPDATE private.dutstar_ledger_posting_batches
     SET status='posted',posted_at=now()
   WHERE id=v_batch_id;

  v_balance_after := v_balance_before + p_amount_minor;

  INSERT INTO private.dutstar_admin_financial_action_audit (
    actor_user_id,actor_email,actor_role,action,target_user_id,target_wallet_id,
    transaction_id,posting_batch_id,reason,before_state,after_state,correlation_id
  ) VALUES (
    p_actor_user_id,lower(btrim(p_actor_email)),p_actor_role,'admin_credit_issued',
    p_target_user_id,p_target_wallet_id,v_transaction_id,v_batch_id,btrim(p_reason),
    jsonb_build_object('walletBalanceMinor',v_balance_before::text),
    jsonb_build_object('walletBalanceMinor',v_balance_after::text,
      'sourceAccount','EQUITY_ADMIN_ADJUSTMENT','amountMinor',p_amount_minor::text),
    p_idempotency_key
  );

  RETURN jsonb_build_object(
    'success',true,'duplicate',false,'transactionId',v_transaction_id,
    'reference',v_reference,'walletBalanceMinor',v_balance_after::text,
    'postingBatchId',v_batch_id,'sourceAccount','EQUITY_ADMIN_ADJUSTMENT'
  );
END;
$function$;

ALTER FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) OWNER TO postgres;

REVOKE ALL ON FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read,dutstar_admin_fn;

GRANT EXECUTE ON FUNCTION private.dutstar_issue_admin_credit_v1(
  text,text,text,text,uuid,bigint,public.bank_currency_code,text,text
) TO dutstar_admin_write;

COMMIT;
