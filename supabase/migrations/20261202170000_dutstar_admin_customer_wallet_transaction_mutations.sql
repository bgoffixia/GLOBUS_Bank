-- Fixed-purpose, audited administrator customer/wallet/transaction mutations.
-- No direct table grants to dutstar_admin_write; the function owner has only
-- column-scoped access and updates explicitly whitelisted fields.
BEGIN;
GRANT SELECT (id,account_status,account_restriction_reason,account_restriction_notes,account_restricted_by_user_id,account_restricted_at,admin_account_tier,first_name,last_name,address,phone,country,city_of_origin,date_of_birth,occupation,updated_at)
  ON public.bank_users TO dutstar_admin_fn;
GRANT UPDATE (account_status,account_restriction_reason,account_restriction_notes,account_restricted_by_user_id,account_restricted_at,admin_account_tier,first_name,last_name,address,phone,country,city_of_origin,date_of_birth,occupation,updated_at)
  ON public.bank_users TO dutstar_admin_fn;
GRANT SELECT (id,user_id,status,transfers_enabled,deposits_enabled,withdrawals_enabled,restriction_reason,restriction_notes,restricted_by_user_id,restricted_at,updated_at)
  ON public.bank_wallets TO dutstar_admin_fn;
GRANT UPDATE (status,transfers_enabled,deposits_enabled,withdrawals_enabled,restriction_reason,restriction_notes,restricted_by_user_id,restricted_at,updated_at)
  ON public.bank_wallets TO dutstar_admin_fn;
GRANT SELECT (id,reference,status,transaction_date,admin_notes)
  ON public.bank_transactions TO dutstar_admin_fn;
GRANT UPDATE (status,transaction_date,admin_notes)
  ON public.bank_transactions TO dutstar_admin_fn;
GRANT INSERT (actor_user_id,target_user_id,action,reason)
  ON public.bank_audit_logs TO dutstar_admin_fn;

CREATE POLICY dutstar_admin_fn_mutation_user_read ON public.bank_users FOR SELECT TO dutstar_admin_fn USING(true);
CREATE POLICY dutstar_admin_fn_mutation_user_update ON public.bank_users FOR UPDATE TO dutstar_admin_fn USING(true) WITH CHECK(true);
CREATE POLICY dutstar_admin_fn_mutation_wallet_read ON public.bank_wallets FOR SELECT TO dutstar_admin_fn USING(true);
CREATE POLICY dutstar_admin_fn_mutation_wallet_update ON public.bank_wallets FOR UPDATE TO dutstar_admin_fn USING(true) WITH CHECK(true);
CREATE POLICY dutstar_admin_fn_mutation_transaction_read ON public.bank_transactions FOR SELECT TO dutstar_admin_fn USING(true);
CREATE POLICY dutstar_admin_fn_mutation_transaction_update ON public.bank_transactions FOR UPDATE TO dutstar_admin_fn USING(true) WITH CHECK(true);
CREATE POLICY dutstar_admin_fn_mutation_audit_insert ON public.bank_audit_logs FOR INSERT TO dutstar_admin_fn WITH CHECK(true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_customer_wallet_transaction_mutation_v1(
  p_action text,p_actor_user_id text,p_target_id text,p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_row record; v_reason text; v_status text; v_current_transaction_status text; v_result jsonb;
BEGIN
  v_reason:=nullif(btrim(p_payload->>'reason'),'');
  IF p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128
     OR p_target_id IS NULL OR length(p_target_id) NOT BETWEEN 1 AND 128
     OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object'
     OR v_reason IS NULL OR length(v_reason) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'invalid administrator mutation' USING ERRCODE='22023';
  END IF;
  IF p_action='customer_status' THEN
    IF p_actor_user_id=p_target_id THEN RAISE EXCEPTION 'self status change prohibited' USING ERRCODE='42501'; END IF;
    v_status:=p_payload->>'accountStatus';
    IF v_status NOT IN ('active','restricted','suspended') THEN RAISE EXCEPTION 'invalid account status' USING ERRCODE='22023'; END IF;
    UPDATE public.bank_users SET account_status=v_status,
      account_restriction_reason=CASE WHEN v_status='restricted' THEN left(v_reason,500) ELSE NULL END,
      account_restriction_notes=NULL,
      account_restricted_by_user_id=CASE WHEN v_status='restricted' THEN p_actor_user_id ELSE NULL END,
      account_restricted_at=CASE WHEN v_status='restricted' THEN now() ELSE NULL END,
      updated_at=now() WHERE id=p_target_id
      RETURNING id,account_status INTO v_row;
    IF NOT FOUND THEN RAISE EXCEPTION 'customer not found' USING ERRCODE='P0002'; END IF;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
      VALUES(p_actor_user_id,p_target_id,CASE v_status WHEN 'suspended' THEN 'suspend_user' WHEN 'restricted' THEN 'restrict_user' ELSE 'restore_user' END,left(v_reason,500));
    RETURN jsonb_build_object('userId',v_row.id,'accountStatus',v_row.account_status);
  ELSIF p_action='customer_profile' THEN
    UPDATE public.bank_users SET
      first_name=CASE WHEN p_payload?'firstName' THEN nullif(btrim(p_payload->>'firstName'),'') ELSE first_name END,
      last_name=CASE WHEN p_payload?'lastName' THEN nullif(btrim(p_payload->>'lastName'),'') ELSE last_name END,
      address=CASE WHEN p_payload?'address' THEN nullif(btrim(p_payload->>'address'),'') ELSE address END,
      phone=CASE WHEN p_payload?'phone' THEN nullif(btrim(p_payload->>'phone'),'') ELSE phone END,
      country=CASE WHEN p_payload?'country' THEN nullif(btrim(p_payload->>'country'),'') ELSE country END,
      city_of_origin=CASE WHEN p_payload?'cityOfOrigin' THEN nullif(btrim(p_payload->>'cityOfOrigin'),'') ELSE city_of_origin END,
      date_of_birth=CASE WHEN p_payload?'dateOfBirth' THEN nullif(p_payload->>'dateOfBirth','')::date ELSE date_of_birth END,
      occupation=CASE WHEN p_payload?'occupation' THEN nullif(btrim(p_payload->>'occupation'),'') ELSE occupation END,
      updated_at=now() WHERE id=p_target_id RETURNING id,first_name,last_name,address,phone,country,city_of_origin,date_of_birth,occupation INTO v_row;
    IF NOT FOUND THEN RAISE EXCEPTION 'customer not found' USING ERRCODE='P0002'; END IF;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason) VALUES(p_actor_user_id,p_target_id,'admin_update_customer_profile',left(v_reason,500));
    RETURN jsonb_build_object('userId',v_row.id,'firstName',v_row.first_name,'lastName',v_row.last_name,'address',v_row.address,'phone',v_row.phone,'country',v_row.country,'cityOfOrigin',v_row.city_of_origin,'dateOfBirth',v_row.date_of_birth,'occupation',v_row.occupation);
  ELSIF p_action='customer_tier' THEN
    v_status:=p_payload->>'adminAccountTier';
    IF v_status IS NOT NULL AND v_status NOT IN ('standard','silver','gold','bronze') THEN RAISE EXCEPTION 'invalid account tier' USING ERRCODE='22023'; END IF;
    UPDATE public.bank_users SET admin_account_tier=v_status,updated_at=now() WHERE id=p_target_id RETURNING id,admin_account_tier INTO v_row;
    IF NOT FOUND THEN RAISE EXCEPTION 'customer not found' USING ERRCODE='P0002'; END IF;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason) VALUES(p_actor_user_id,p_target_id,'assign_customer_account_tier',left(v_reason,500));
    RETURN jsonb_build_object('userId',v_row.id,'adminAccountTier',v_row.admin_account_tier);
  ELSIF p_action='wallet_controls' THEN
    UPDATE public.bank_wallets SET
      status=CASE WHEN p_payload?'status' THEN p_payload->>'status' ELSE status END,
      transfers_enabled=CASE WHEN p_payload?'transfersEnabled' THEN (p_payload->>'transfersEnabled')::boolean ELSE transfers_enabled END,
      deposits_enabled=CASE WHEN p_payload?'depositsEnabled' THEN (p_payload->>'depositsEnabled')::boolean ELSE deposits_enabled END,
      withdrawals_enabled=CASE WHEN p_payload?'withdrawalsEnabled' THEN (p_payload->>'withdrawalsEnabled')::boolean ELSE withdrawals_enabled END,
      restriction_reason=CASE WHEN p_payload->>'status'='restricted' THEN left(v_reason,500) WHEN p_payload->>'status'='active' THEN NULL ELSE restriction_reason END,
      restriction_notes=CASE WHEN p_payload->>'status' IN ('active','restricted') THEN NULL ELSE restriction_notes END,
      restricted_by_user_id=CASE WHEN p_payload->>'status'='restricted' THEN p_actor_user_id WHEN p_payload->>'status'='active' THEN NULL ELSE restricted_by_user_id END,
      restricted_at=CASE WHEN p_payload->>'status'='restricted' THEN now() WHEN p_payload->>'status'='active' THEN NULL ELSE restricted_at END,
      updated_at=now() WHERE id=p_target_id::uuid RETURNING id,user_id,status,transfers_enabled,deposits_enabled,withdrawals_enabled INTO v_row;
    IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found' USING ERRCODE='P0002'; END IF;
    IF p_payload?'status' AND p_payload->>'status' NOT IN ('active','restricted','closed') THEN RAISE EXCEPTION 'invalid wallet status' USING ERRCODE='22023'; END IF;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason) VALUES(p_actor_user_id,v_row.user_id,'admin_update_wallet_controls',left(v_reason,500));
    RETURN jsonb_build_object('walletId',v_row.id,'userId',v_row.user_id,'status',v_row.status,'transfersEnabled',v_row.transfers_enabled,'depositsEnabled',v_row.deposits_enabled,'withdrawalsEnabled',v_row.withdrawals_enabled);
  ELSIF p_action='transaction_status' THEN
    v_status:=p_payload->>'status';
    IF v_status NOT IN ('pending','completed','failed','rejected','reversed') THEN RAISE EXCEPTION 'invalid transaction status' USING ERRCODE='22023'; END IF;
    SELECT status::text INTO v_current_transaction_status FROM public.bank_transactions WHERE id=p_target_id::uuid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found' USING ERRCODE='P0002'; END IF;
    IF v_current_transaction_status IN ('completed','reversed') AND v_status<>v_current_transaction_status THEN
      RAISE EXCEPTION 'posted transaction history is immutable; use a compensating reversal' USING ERRCODE='55000'; END IF;
    IF v_status='reversed' AND v_current_transaction_status<>'reversed' THEN
      RAISE EXCEPTION 'use the compensating reversal workflow to reverse a transaction' USING ERRCODE='55000'; END IF;
    IF v_status='completed' AND v_current_transaction_status<>'completed' THEN
      IF NOT EXISTS(SELECT 1 FROM public.bank_ledger_entries WHERE transaction_id=p_target_id::uuid) OR
         EXISTS(SELECT currency FROM public.bank_ledger_entries WHERE transaction_id=p_target_id::uuid GROUP BY currency
                HAVING sum(CASE WHEN side='debit' THEN amount_minor ELSE 0 END)<>sum(CASE WHEN side='credit' THEN amount_minor ELSE 0 END)) THEN
        RAISE EXCEPTION 'transaction cannot be completed without balanced ledger postings' USING ERRCODE='55000';
      END IF;
    END IF;
    UPDATE public.bank_transactions SET status=v_status::public.bank_transaction_status,
      admin_notes=CASE WHEN p_payload?'adminNotes' THEN left(nullif(btrim(p_payload->>'adminNotes'),''),1000) ELSE admin_notes END
      WHERE id=p_target_id::uuid RETURNING id,reference,status,admin_notes INTO v_row;
    IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found' USING ERRCODE='P0002'; END IF;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason) VALUES(p_actor_user_id,coalesce(p_payload->>'targetUserId',p_actor_user_id),'override_transaction_status',left('Transaction '||v_row.reference||': '||v_reason,500));
    RETURN jsonb_build_object('transactionId',v_row.id,'reference',v_row.reference,'status',v_row.status,'adminNotes',v_row.admin_notes);
  ELSIF p_action='transaction_date' THEN
    IF p_payload?'transactionDate' AND nullif(p_payload->>'transactionDate','') IS NOT NULL
       AND (p_payload->>'transactionDate')::date IS NULL THEN RAISE EXCEPTION 'invalid transaction date' USING ERRCODE='22023'; END IF;
    UPDATE public.bank_transactions SET transaction_date=CASE WHEN p_payload?'transactionDate' THEN nullif(p_payload->>'transactionDate','')::date ELSE transaction_date END,
      admin_notes=CASE WHEN p_payload?'adminNotes' THEN left(nullif(btrim(p_payload->>'adminNotes'),''),1000) ELSE admin_notes END
      WHERE id=p_target_id::uuid RETURNING id,reference,transaction_date INTO v_row;
    IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found' USING ERRCODE='P0002'; END IF;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason) VALUES(p_actor_user_id,coalesce(p_payload->>'targetUserId',p_actor_user_id),'admin_update_transaction_date',left('Transaction '||v_row.reference||': '||v_reason,500));
    RETURN jsonb_build_object('transactionId',v_row.id,'reference',v_row.reference,'transactionDate',v_row.transaction_date);
  ELSE
    RAISE EXCEPTION 'unsupported administrator mutation' USING ERRCODE='22023';
  END IF;
END; $$;
ALTER FUNCTION private.dutstar_admin_customer_wallet_transaction_mutation_v1(text,text,text,jsonb) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_wallet_transaction_mutation_v1(text,text,text,jsonb) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_wallet_transaction_mutation_v1(text,text,text,jsonb) TO dutstar_admin_write;
COMMIT;
