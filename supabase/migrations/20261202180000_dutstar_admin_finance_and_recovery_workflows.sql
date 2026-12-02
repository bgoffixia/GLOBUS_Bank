-- DUTSTAR finance/admin parity: transfer settlement, funding review,
-- wallet FX conversion, transaction metadata correction and PIN reset.
-- Fixed-purpose SECURITY DEFINER capabilities only; no general table grants.
BEGIN;
GRANT USAGE ON SCHEMA private TO dutstar_admin_fn;

GRANT SELECT (id,account_status,transaction_pin_hash,transaction_pin_failed_attempts,transaction_pin_locked_until)
 ON public.bank_users TO dutstar_admin_fn;
GRANT UPDATE (transaction_pin_hash,transaction_pin_failed_attempts,transaction_pin_locked_until,updated_at)
 ON public.bank_users TO dutstar_admin_fn;
GRANT SELECT (id,user_id,currency,status,transfers_enabled,deposits_enabled,withdrawals_enabled)
 ON public.bank_wallets TO dutstar_admin_fn;
GRANT SELECT (id,reference,idempotency_key,initiated_by_user_id,from_user_id,to_user_id,from_wallet_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,description,admin_notes,correction_of_transaction_id,reversal_of_transaction_id,correction_reason,mode,transaction_date,created_at)
 ON public.bank_transactions TO dutstar_admin_fn;
GRANT INSERT (id,reference,idempotency_key,initiated_by_user_id,from_user_id,to_user_id,from_wallet_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,description,counterparty,admin_reference,admin_notes,correction_of_transaction_id,reversal_of_transaction_id,correction_reason,mode,transaction_date)
 ON public.bank_transactions TO dutstar_admin_fn;
GRANT UPDATE (status,transaction_date,description,admin_notes,correction_reason)
 ON public.bank_transactions TO dutstar_admin_fn;
GRANT SELECT (id,transaction_id,wallet_id,account_code,currency,side,amount_minor)
 ON public.bank_ledger_entries TO dutstar_admin_fn;
GRANT INSERT (transaction_id,wallet_id,account_code,currency,side,amount_minor)
 ON public.bank_ledger_entries TO dutstar_admin_fn;
GRANT SELECT (user_id,wallet_id,restriction_type,status,effective_at,expires_at)
 ON public.bank_restrictions TO dutstar_admin_fn;
GRANT INSERT (actor_user_id,target_user_id,action,reason)
 ON public.bank_audit_logs TO dutstar_admin_fn;

CREATE POLICY dutstar_admin_fn_fin_wallet_read ON public.bank_wallets FOR SELECT TO dutstar_admin_fn USING(true);
CREATE POLICY dutstar_admin_fn_fin_user_read ON public.bank_users FOR SELECT TO dutstar_admin_fn USING(true);
CREATE POLICY dutstar_admin_fn_fin_user_update ON public.bank_users FOR UPDATE TO dutstar_admin_fn USING(true) WITH CHECK(true);
CREATE POLICY dutstar_admin_fn_fin_transaction_read ON public.bank_transactions FOR SELECT TO dutstar_admin_fn USING(true);
CREATE POLICY dutstar_admin_fn_fin_transaction_insert ON public.bank_transactions FOR INSERT TO dutstar_admin_fn WITH CHECK(true);
CREATE POLICY dutstar_admin_fn_fin_transaction_update ON public.bank_transactions FOR UPDATE TO dutstar_admin_fn USING(true) WITH CHECK(true);
CREATE POLICY dutstar_admin_fn_fin_ledger_read ON public.bank_ledger_entries FOR SELECT TO dutstar_admin_fn USING(true);
CREATE POLICY dutstar_admin_fn_fin_ledger_insert ON public.bank_ledger_entries FOR INSERT TO dutstar_admin_fn WITH CHECK(true);
CREATE POLICY dutstar_admin_fn_fin_restriction_read ON public.bank_restrictions FOR SELECT TO dutstar_admin_fn USING(true);
CREATE POLICY dutstar_admin_fn_fin_audit_insert ON public.bank_audit_logs FOR INSERT TO dutstar_admin_fn WITH CHECK(true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_finance_mutation_v1(
 p_action text,p_actor text,p_target uuid,p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE
 v_tx record; v_wallet record; v_target_wallet record; v_user record;
 v_user_id text; v_reason text; v_decision text; v_is_debit boolean;
 v_amount bigint; v_balance bigint; v_reserved bigint; v_target_amount bigint;
 v_rate numeric; v_source_tx uuid; v_target_tx uuid; v_ref text;
BEGIN
 IF p_action IS NULL OR p_action NOT IN (
   'reset_pin','password_reset_audit','create_funding_request','process_transfer',
   'review_funding','correct_transaction','reverse_transaction','convert_wallet'
 ) OR p_actor IS NULL OR length(p_actor) NOT BETWEEN 1 AND 128
   OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object'
 THEN RAISE EXCEPTION 'invalid finance mutation' USING ERRCODE='22023'; END IF;
 v_reason:=nullif(btrim(p_payload->>'reason'),'');
 IF v_reason IS NULL OR length(v_reason) NOT BETWEEN 8 AND 500 THEN
   RAISE EXCEPTION 'reason required' USING ERRCODE='22023'; END IF;

 IF p_action='reset_pin' THEN
   v_user_id:=p_payload->>'userId';
   IF v_user_id IS NULL OR length(v_user_id) NOT BETWEEN 1 AND 128 THEN
     RAISE EXCEPTION 'invalid customer' USING ERRCODE='22023'; END IF;
   UPDATE public.bank_users SET transaction_pin_hash=NULL,transaction_pin_failed_attempts=0,
     transaction_pin_locked_until=NULL,updated_at=now() WHERE id=v_user_id RETURNING id INTO v_user_id;
   IF NOT FOUND THEN RAISE EXCEPTION 'customer not found' USING ERRCODE='P0002'; END IF;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_user_id,'reset_transaction_pin',left(v_reason,500));
   RETURN jsonb_build_object('userId',v_user_id,'configured',false);
 END IF;

 IF p_action='password_reset_audit' THEN
   v_user_id:=p_payload->>'userId';
   IF v_user_id IS NULL OR length(v_user_id) NOT BETWEEN 1 AND 128 THEN
     RAISE EXCEPTION 'invalid customer' USING ERRCODE='22023'; END IF;
   IF NOT EXISTS(SELECT 1 FROM public.bank_users WHERE id=v_user_id) THEN
     RAISE EXCEPTION 'customer not found' USING ERRCODE='P0002'; END IF;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_user_id,'request_password_reset',left(v_reason,500));
   RETURN jsonb_build_object('userId',v_user_id,'recoveryRequested',true);
 END IF;

 IF p_action='create_funding_request' THEN
   v_user_id:=p_payload->>'userId'; v_decision:=p_payload->>'direction';
   IF v_user_id IS NULL OR length(v_user_id) NOT BETWEEN 1 AND 128
      OR v_decision IS NULL OR v_decision NOT IN ('credit','debit')
      OR p_payload->>'currency' IS NULL OR p_payload->>'currency' NOT IN ('USD','EUR','GBP','NGN','CAD','AUD')
      OR p_payload->>'amountMinor' IS NULL OR p_payload->>'amountMinor' !~ '^[1-9][0-9]{0,17}$'
      OR length(coalesce(p_payload->>'idempotencyKey','')) NOT BETWEEN 8 AND 100
      OR length(coalesce(p_payload->>'senderName','')) NOT BETWEEN 1 AND 120
      OR length(coalesce(p_payload->>'description','')) NOT BETWEEN 1 AND 240 THEN
     RAISE EXCEPTION 'invalid funding request' USING ERRCODE='22023'; END IF;
   v_amount:=(p_payload->>'amountMinor')::bigint;
   SELECT * INTO v_tx FROM public.bank_transactions WHERE idempotency_key=p_payload->>'idempotencyKey' FOR UPDATE;
   IF FOUND THEN
     IF v_tx.type='admin_funding' AND v_tx.initiated_by_user_id=p_actor
       AND v_tx.from_user_id IS NOT DISTINCT FROM CASE WHEN v_decision='debit' THEN v_user_id ELSE NULL END
       AND v_tx.to_user_id IS NOT DISTINCT FROM CASE WHEN v_decision='credit' THEN v_user_id ELSE NULL END
       AND v_tx.currency::text=(p_payload->>'currency') AND v_tx.amount_minor=v_amount THEN
       RETURN jsonb_build_object('transactionId',v_tx.id,'reference',v_tx.reference,'status',v_tx.status,'duplicate',true);
     END IF;
     RAISE EXCEPTION 'idempotency key conflict' USING ERRCODE='23505';
   END IF;
   SELECT id,account_status INTO v_user FROM public.bank_users WHERE id=v_user_id FOR UPDATE;
   IF NOT FOUND OR v_user.account_status<>'active' THEN RAISE EXCEPTION 'customer account unavailable' USING ERRCODE='55000'; END IF;
   SELECT id,user_id,currency,status INTO v_wallet FROM public.bank_wallets
    WHERE user_id=v_user_id AND currency::text=(p_payload->>'currency') FOR UPDATE;
   IF NOT FOUND OR v_wallet.status<>'active' THEN RAISE EXCEPTION 'active customer wallet unavailable' USING ERRCODE='55000'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_user_id
     AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id) AND r.status='active' AND r.effective_at<=now()
     AND (r.expires_at IS NULL OR r.expires_at>now())
     AND (r.restriction_type IN ('suspend_user','freeze_wallet','under_review','read_only')
       OR (v_decision='credit' AND r.restriction_type='restrict_deposits')
       OR (v_decision='debit' AND r.restriction_type IN ('restrict_outgoing_transfers','restrict_withdrawals')))) THEN
     RAISE EXCEPTION 'customer wallet restricted' USING ERRCODE='42501'; END IF;
   IF v_decision='debit' THEN
     SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)::bigint
       INTO v_balance FROM public.bank_ledger_entries WHERE wallet_id=v_wallet.id;
     SELECT coalesce(sum(amount_minor+fee_minor),0)::bigint INTO v_reserved FROM public.bank_transactions
       WHERE from_wallet_id=v_wallet.id AND status='pending'
        AND type IN ('external_transfer','admin_funding','admin_adjustment');
     IF v_balance-v_reserved<v_amount THEN RAISE EXCEPTION 'insufficient available balance' USING ERRCODE='55000'; END IF;
   END IF;
   v_source_tx:=gen_random_uuid();
   INSERT INTO public.bank_transactions(id,reference,idempotency_key,initiated_by_user_id,from_user_id,to_user_id,from_wallet_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,counterparty,description,admin_reference,mode,transaction_date)
    VALUES(v_source_tx,'ADJ-'||substr(v_source_tx::text,1,8),p_payload->>'idempotencyKey',p_actor,
      CASE WHEN v_decision='debit' THEN v_user_id ELSE NULL END,CASE WHEN v_decision='credit' THEN v_user_id ELSE NULL END,
      CASE WHEN v_decision='debit' THEN v_wallet.id ELSE NULL END,CASE WHEN v_decision='credit' THEN v_wallet.id ELSE NULL END,
      'admin_funding','pending',(p_payload->>'currency')::public.bank_currency_code,v_amount,0,left(p_payload->>'senderName',120),
      left(p_payload->>'description',240),nullif(left(p_payload->>'internalReference',120),''),'internal_ledger',current_date);
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_user_id,'request_admin_funding',left('Funding adjustment pending second-admin review: '||v_decision||' '||v_amount||' '||(p_payload->>'currency')||'. '||v_reason,500));
   RETURN jsonb_build_object('transactionId',v_source_tx,'reference','ADJ-'||substr(v_source_tx::text,1,8),'status','pending','requiresSecondApproval',true);
 END IF;

 IF p_action='process_transfer' THEN
   SELECT * INTO v_tx FROM public.bank_transactions WHERE id=p_target FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found' USING ERRCODE='P0002'; END IF;
   IF v_tx.type<>'external_transfer' OR v_tx.status<>'pending' OR v_tx.from_wallet_id IS NULL OR v_tx.from_user_id IS NULL THEN
     RAISE EXCEPTION 'only pending transfer requests with source wallet can be processed' USING ERRCODE='55000'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_ledger_entries WHERE transaction_id=v_tx.id) THEN
     RAISE EXCEPTION 'transfer already has ledger postings' USING ERRCODE='23505'; END IF;
   SELECT id,account_status INTO v_user FROM public.bank_users WHERE id=v_tx.from_user_id FOR UPDATE;
   SELECT id,user_id,currency,status,transfers_enabled INTO v_wallet FROM public.bank_wallets WHERE id=v_tx.from_wallet_id FOR UPDATE;
   IF NOT FOUND OR v_wallet.user_id<>v_tx.from_user_id OR v_wallet.status<>'active'
     OR NOT v_wallet.transfers_enabled OR v_user.account_status<>'active' THEN
     RAISE EXCEPTION 'source account or wallet unavailable' USING ERRCODE='55000'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_tx.from_user_id
     AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id) AND r.status='active' AND r.effective_at<=now()
     AND (r.expires_at IS NULL OR r.expires_at>now())
     AND r.restriction_type IN ('suspend_user','restrict_outgoing_transfers','restrict_withdrawals','freeze_wallet','under_review','read_only')) THEN
     RAISE EXCEPTION 'transfer restricted' USING ERRCODE='42501'; END IF;
   v_amount:=v_tx.amount_minor+coalesce(v_tx.fee_minor,0);
   SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)::bigint
     INTO v_balance FROM public.bank_ledger_entries WHERE wallet_id=v_wallet.id;
   SELECT coalesce(sum(amount_minor+fee_minor),0)::bigint INTO v_reserved FROM public.bank_transactions
     WHERE from_wallet_id=v_wallet.id AND type IN ('external_transfer','admin_funding','admin_adjustment')
       AND status='pending' AND id<>v_tx.id;
   IF v_balance-v_reserved<v_amount THEN RAISE EXCEPTION 'insufficient available balance' USING ERRCODE='55000'; END IF;
   INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
    VALUES(v_tx.id,v_wallet.id,'wallet:'||v_wallet.id,v_tx.currency,'debit',v_amount),
          (v_tx.id,NULL,'internal:transfer-clearing:'||v_tx.currency,v_tx.currency,'credit',v_amount);
   UPDATE public.bank_transactions SET status='completed' WHERE id=v_tx.id RETURNING * INTO v_tx;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_tx.from_user_id,'process_internal_transfer',left('Transaction '||v_tx.reference||': '||v_reason||'. pending -> completed',500));
   RETURN jsonb_build_object('transactionId',v_tx.id,'reference',v_tx.reference,'status',v_tx.status);
 END IF;

 IF p_action='review_funding' THEN
   SELECT * INTO v_tx FROM public.bank_transactions WHERE id=p_target FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'funding request not found' USING ERRCODE='P0002'; END IF;
   IF v_tx.type NOT IN ('admin_funding','admin_adjustment') OR v_tx.status<>'pending' OR v_tx.initiated_by_user_id=p_actor THEN
     RAISE EXCEPTION 'funding request requires independent second-admin review' USING ERRCODE='55000'; END IF;
   v_decision:=p_payload->>'decision';
   IF v_decision IS NULL OR v_decision NOT IN ('approve','reject') THEN RAISE EXCEPTION 'invalid review decision' USING ERRCODE='22023'; END IF;
   v_is_debit:=v_tx.from_wallet_id IS NOT NULL;
   IF coalesce(v_tx.from_wallet_id,v_tx.to_wallet_id) IS NULL OR coalesce(v_tx.from_user_id,v_tx.to_user_id) IS NULL THEN
     RAISE EXCEPTION 'funding request lacks wallet or customer' USING ERRCODE='22023'; END IF;
   SELECT id,account_status INTO v_user FROM public.bank_users WHERE id=coalesce(v_tx.from_user_id,v_tx.to_user_id) FOR UPDATE;
   SELECT id,user_id,currency,status INTO v_wallet FROM public.bank_wallets WHERE id=coalesce(v_tx.from_wallet_id,v_tx.to_wallet_id) FOR UPDATE;
   IF NOT FOUND OR v_wallet.user_id<>v_user.id OR v_wallet.currency<>v_tx.currency OR v_wallet.status<>'active' OR v_user.account_status<>'active' THEN
     RAISE EXCEPTION 'funding wallet or customer unavailable' USING ERRCODE='55000'; END IF;
   IF v_decision='approve' AND EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_user.id
     AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id) AND r.status='active' AND r.effective_at<=now()
     AND (r.expires_at IS NULL OR r.expires_at>now())
     AND (r.restriction_type IN ('suspend_user','restrict_deposits','restrict_withdrawals','freeze_wallet','under_review','read_only')
       OR (v_is_debit AND r.restriction_type='restrict_outgoing_transfers'))) THEN
     RAISE EXCEPTION 'funding restricted' USING ERRCODE='42501'; END IF;
   IF v_decision='approve' AND v_is_debit THEN
     SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)::bigint
       INTO v_balance FROM public.bank_ledger_entries WHERE wallet_id=v_wallet.id;
     SELECT coalesce(sum(amount_minor+fee_minor),0)::bigint INTO v_reserved FROM public.bank_transactions
       WHERE from_wallet_id=v_wallet.id AND type IN ('external_transfer','admin_funding','admin_adjustment')
         AND status='pending' AND id<>v_tx.id;
     IF v_balance-v_reserved<v_tx.amount_minor THEN RAISE EXCEPTION 'reserved debit balance unavailable' USING ERRCODE='55000'; END IF;
   END IF;
   IF v_decision='approve' THEN
     INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
      VALUES(v_tx.id,NULL,'internal:balance-adjustment:'||v_tx.currency,v_tx.currency,CASE WHEN v_is_debit THEN 'credit' ELSE 'debit' END,v_tx.amount_minor),
            (v_tx.id,v_wallet.id,'wallet:'||v_wallet.id,v_tx.currency,CASE WHEN v_is_debit THEN 'debit' ELSE 'credit' END,v_tx.amount_minor);
   END IF;
   UPDATE public.bank_transactions SET status=CASE WHEN v_decision='approve' THEN 'completed'::public.bank_transaction_status ELSE 'failed'::public.bank_transaction_status END
    WHERE id=v_tx.id RETURNING * INTO v_tx;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_user.id,CASE WHEN v_decision='approve' THEN 'approve_admin_funding' ELSE 'reject_admin_funding' END,left('Funding '||v_tx.reference||': '||v_decision||'. '||v_reason,500));
   RETURN jsonb_build_object('transactionId',v_tx.id,'reference',v_tx.reference,'status',v_tx.status,'decision',v_decision);
 END IF;

 IF p_action='correct_transaction' THEN
   SELECT * INTO v_tx FROM public.bank_transactions WHERE id=p_target FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found' USING ERRCODE='P0002'; END IF;
   IF v_tx.status IN ('completed','reversed') THEN RAISE EXCEPTION 'posted financial history is immutable; use a compensating reversal' USING ERRCODE='55000'; END IF;
   UPDATE public.bank_transactions SET
     transaction_date=CASE WHEN p_payload?'transactionDate' THEN nullif(p_payload->>'transactionDate','')::date ELSE transaction_date END,
     description=CASE WHEN p_payload?'description' THEN left(btrim(p_payload->>'description'),240) ELSE description END,
     admin_notes=CASE WHEN p_payload?'adminNotes' THEN left(nullif(btrim(p_payload->>'adminNotes'),''),1000) ELSE admin_notes END,
     correction_reason=left(v_reason,500)
    WHERE id=v_tx.id RETURNING * INTO v_tx;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,coalesce(v_tx.from_user_id,v_tx.to_user_id,p_actor),'admin_correct_transaction_metadata',left('Transaction '||v_tx.reference||': '||v_reason,500));
   RETURN jsonb_build_object('transactionId',v_tx.id,'reference',v_tx.reference,'transactionDate',v_tx.transaction_date,'description',v_tx.description,'adminNotes',v_tx.admin_notes);
 END IF;

 IF p_action='reverse_transaction' THEN
   SELECT * INTO v_tx FROM public.bank_transactions WHERE id=p_target FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found' USING ERRCODE='P0002'; END IF;
   IF v_tx.type='reversal' THEN RAISE EXCEPTION 'a reversal cannot itself be reversed' USING ERRCODE='55000'; END IF;
   SELECT id,reference INTO v_target_tx,v_ref FROM public.bank_transactions WHERE reversal_of_transaction_id=v_tx.id LIMIT 1;
   IF FOUND THEN RETURN jsonb_build_object('transactionId',v_target_tx,'reference',v_ref,'status','completed','duplicate',true); END IF;
   IF v_tx.status<>'completed' THEN RAISE EXCEPTION 'only completed original transactions can be reversed' USING ERRCODE='55000'; END IF;
   IF NOT EXISTS(SELECT 1 FROM public.bank_ledger_entries WHERE transaction_id=v_tx.id) OR
      EXISTS(SELECT currency FROM public.bank_ledger_entries WHERE transaction_id=v_tx.id GROUP BY currency
       HAVING sum(CASE WHEN side='debit' THEN amount_minor ELSE 0 END)<>sum(CASE WHEN side='credit' THEN amount_minor ELSE 0 END)) THEN
     RAISE EXCEPTION 'original ledger postings are missing or unbalanced' USING ERRCODE='55000'; END IF;
   IF (SELECT count(DISTINCT currency) FROM public.bank_ledger_entries WHERE transaction_id=v_tx.id)>1 THEN
     RAISE EXCEPTION 'multi-currency transaction requires specialist correction' USING ERRCODE='55000'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_ledger_entries original WHERE original.transaction_id=v_tx.id AND original.wallet_id IS NOT NULL
     GROUP BY original.wallet_id HAVING
       (SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)::bigint
        FROM public.bank_ledger_entries le WHERE le.wallet_id=original.wallet_id)
       < sum(CASE WHEN original.side='credit' THEN original.amount_minor ELSE -original.amount_minor END)) THEN
     RAISE EXCEPTION 'wallet balance is insufficient for safe reversal' USING ERRCODE='55000'; END IF;
   v_source_tx:=gen_random_uuid();
   INSERT INTO public.bank_transactions(id,reference,idempotency_key,initiated_by_user_id,from_user_id,to_user_id,from_wallet_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,description,admin_reference,correction_of_transaction_id,reversal_of_transaction_id,correction_reason,mode,transaction_date)
    VALUES(v_source_tx,'REV-'||substr(v_source_tx::text,1,8),'dutstar-reversal:'||v_tx.id::text,p_actor,v_tx.from_user_id,v_tx.to_user_id,v_tx.from_wallet_id,v_tx.to_wallet_id,
      'reversal','completed',v_tx.currency,v_tx.amount_minor,v_tx.fee_minor,'Reversal of '||v_tx.reference||': '||v_reason,v_tx.admin_reference,v_tx.id,v_tx.id,left(v_reason,500),'internal_ledger',current_date);
   INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
    SELECT v_source_tx,wallet_id,account_code,currency,CASE WHEN side='debit' THEN 'credit' ELSE 'debit' END,amount_minor
      FROM public.bank_ledger_entries WHERE transaction_id=v_tx.id;
   UPDATE public.bank_transactions SET status='reversed' WHERE id=v_tx.id;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,coalesce(v_tx.from_user_id,v_tx.to_user_id,p_actor),'admin_reverse_transaction',left('Transaction '||v_tx.reference||' reversed as '||'REV-'||substr(v_source_tx::text,1,8)||': '||v_reason,500));
   RETURN jsonb_build_object('transactionId',v_source_tx,'reference','REV-'||substr(v_source_tx::text,1,8),'status','completed','reversedTransactionId',v_tx.id);
 END IF;

 IF p_action='convert_wallet' THEN
   IF p_payload->>'walletId' IS NULL OR p_payload->>'expectedBalanceMinor' IS NULL OR p_payload->>'expectedBalanceMinor' !~ '^[0-9]{1,18}$'
     OR p_payload->>'rate' IS NULL OR (p_payload->>'rate')::numeric<=0 OR (p_payload->>'rate')::numeric>1000000000
     OR length(coalesce(p_payload->>'idempotencyKey','')) NOT BETWEEN 8 AND 100 THEN
     RAISE EXCEPTION 'invalid wallet conversion request' USING ERRCODE='22023'; END IF;
   v_rate:=(p_payload->>'rate')::numeric;
   SELECT id,user_id,currency,status INTO v_wallet FROM public.bank_wallets WHERE id=(p_payload->>'walletId')::uuid FOR UPDATE;
   IF NOT FOUND OR v_wallet.currency='USD' OR v_wallet.status<>'active' THEN RAISE EXCEPTION 'source wallet unavailable' USING ERRCODE='55000'; END IF;
   SELECT id,account_status INTO v_user FROM public.bank_users WHERE id=v_wallet.user_id FOR UPDATE;
   IF v_user.account_status<>'active' OR EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_user.id
      AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id) AND r.status='active' AND r.effective_at<=now()
      AND (r.expires_at IS NULL OR r.expires_at>now())
      AND r.restriction_type IN ('suspend_user','restrict_outgoing_transfers','restrict_withdrawals','restrict_deposits','freeze_wallet','under_review','read_only')) THEN
      RAISE EXCEPTION 'account or wallet restricted' USING ERRCODE='42501'; END IF;
   SELECT id,user_id,currency,status INTO v_target_wallet FROM public.bank_wallets WHERE user_id=v_wallet.user_id AND currency='USD' FOR UPDATE;
   IF NOT FOUND OR v_target_wallet.status<>'active' THEN RAISE EXCEPTION 'active USD wallet required' USING ERRCODE='55000'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_user.id
      AND (r.wallet_id IS NULL OR r.wallet_id IN (v_wallet.id,v_target_wallet.id))
      AND r.status='active' AND r.effective_at<=now() AND (r.expires_at IS NULL OR r.expires_at>now())) THEN
     RAISE EXCEPTION 'source or USD wallet has an active restriction' USING ERRCODE='42501'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_transactions t WHERE t.status='pending'
      AND (t.from_wallet_id IN (v_wallet.id,v_target_wallet.id) OR t.to_wallet_id IN (v_wallet.id,v_target_wallet.id))) THEN
     RAISE EXCEPTION 'pending transaction must be resolved before conversion' USING ERRCODE='55000'; END IF;
   SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)::bigint INTO v_balance
    FROM public.bank_ledger_entries WHERE wallet_id=v_wallet.id;
   IF v_balance<=0 OR v_balance::text<>(p_payload->>'expectedBalanceMinor') THEN
     RAISE EXCEPTION 'source balance changed; refresh conversion preview' USING ERRCODE='40001'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_transactions WHERE idempotency_key IN
     ('dutstar-fx:'||(p_payload->>'idempotencyKey')||':src','dutstar-fx:'||(p_payload->>'idempotencyKey')||':usd')) THEN
     RAISE EXCEPTION 'conversion idempotency key already used' USING ERRCODE='23505'; END IF;
   v_target_amount:=round(v_balance*v_rate)::bigint;
   IF v_target_amount<=0 THEN RAISE EXCEPTION 'converted amount rounds to zero' USING ERRCODE='22023'; END IF;
   v_source_tx:=gen_random_uuid(); v_target_tx:=gen_random_uuid();
   INSERT INTO public.bank_transactions(id,reference,idempotency_key,initiated_by_user_id,from_user_id,from_wallet_id,type,status,currency,amount_minor,fee_minor,description,admin_reference,mode,transaction_date)
    VALUES(v_source_tx,'FXS-'||substr(v_source_tx::text,1,8),'dutstar-fx:'||(p_payload->>'idempotencyKey')||':src',p_actor,v_user.id,v_wallet.id,'exchange_request','completed',v_wallet.currency,v_balance,0,'Legacy wallet currency conversion','USD conversion','internal_ledger',current_date);
   INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
    VALUES(v_source_tx,v_wallet.id,'wallet:'||v_wallet.id,v_wallet.currency,'debit',v_balance),
          (v_source_tx,NULL,'internal:fx-clearing:'||v_wallet.currency,v_wallet.currency,'credit',v_balance);
   INSERT INTO public.bank_transactions(id,reference,idempotency_key,initiated_by_user_id,to_user_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,description,admin_reference,mode,transaction_date)
    VALUES(v_target_tx,'FXU-'||substr(v_target_tx::text,1,8),'dutstar-fx:'||(p_payload->>'idempotencyKey')||':usd',p_actor,v_user.id,v_target_wallet.id,'exchange_request','completed','USD',v_target_amount,0,'Legacy wallet currency conversion','Source '||v_wallet.currency,'internal_ledger',current_date);
   INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
    VALUES(v_target_tx,NULL,'internal:fx-clearing:USD','USD','debit',v_target_amount),
          (v_target_tx,v_target_wallet.id,'wallet:'||v_target_wallet.id,'USD','credit',v_target_amount);
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_user.id,'convert_legacy_wallet_currency',left(v_wallet.currency||' -> USD at rate '||v_rate||'; '||v_reason,500));
   RETURN jsonb_build_object('sourceTransactionId',v_source_tx,'targetTransactionId',v_target_tx,'sourceAmountMinor',v_balance::text,'targetAmountMinor',v_target_amount::text,'rate',v_rate);
 END IF;
 RAISE EXCEPTION 'unsupported finance mutation' USING ERRCODE='22023';
END; $function$;
ALTER FUNCTION private.dutstar_admin_finance_mutation_v1(text,text,uuid,jsonb) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_finance_mutation_v1(text,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_finance_mutation_v1(text,text,uuid,jsonb) TO dutstar_admin_write;
COMMIT;

      OR length(coalesce(p_payload->>'idempotencyKey','')) NOT BETWEEN 8 AND 100
      OR length(coalesce(p_payload->>'senderName','')) NOT BETWEEN 1 AND 120
      OR length(coalesce(p_payload->>'description','')) NOT BETWEEN 1 AND 240 THEN
     RAISE EXCEPTION 'invalid funding request' USING ERRCODE='22023'; END IF;
   v_amount:=(p_payload->>'amountMinor')::bigint;
   IF EXISTS(SELECT 1 FROM public.bank_transactions WHERE idempotency_key=p_payload->>'idempotencyKey') THEN
     SELECT * INTO v_tx FROM public.bank_transactions WHERE idempotency_key=p_payload->>'idempotencyKey';
     IF v_tx.type='admin_funding' AND v_tx.initiated_by_user_id=p_actor AND
       v_tx.from_user_id IS NOT DISTINCT FROM CASE WHEN v_decision='debit' THEN v_user_id ELSE NULL END AND
       v_tx.to_user_id IS NOT DISTINCT FROM CASE WHEN v_decision='credit' THEN v_user_id ELSE NULL END AND
       v_tx.currency::text=(p_payload->>'currency') AND v_tx.amount_minor=v_amount THEN
       RETURN jsonb_build_object('transactionId',v_tx.id,'reference',v_tx.reference,'status',v_tx.status,'duplicate',true);
     END IF;
     RAISE EXCEPTION 'idempotency key conflict' USING ERRCODE='23505';
   END IF;
   SELECT * INTO v_user FROM public.bank_users WHERE id=v_user_id FOR UPDATE;
   IF NOT FOUND OR v_user.account_status<>'active' THEN RAISE EXCEPTION 'customer account unavailable' USING ERRCODE='55000'; END IF;
   SELECT id,user_id,currency,status INTO v_wallet FROM public.bank_wallets WHERE user_id=v_user_id AND currency::text=p_payload->>'currency' FOR UPDATE;
   IF NOT FOUND OR v_wallet.status<>'active' THEN RAISE EXCEPTION 'active customer wallet unavailable' USING ERRCODE='55000'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_user_id AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id)
     AND r.status='active' AND r.effective_at<=now() AND (r.expires_at IS NULL OR r.expires_at>now())
     AND (r.restriction_type IN ('suspend_user','freeze_wallet','under_review','read_only')
       OR (v_decision='credit' AND r.restriction_type='restrict_deposits')
       OR (v_decision='debit' AND r.restriction_type IN ('restrict_outgoing_transfers','restrict_withdrawals')))) THEN
     RAISE EXCEPTION 'customer wallet restricted' USING ERRCODE='42501'; END IF;
   IF v_decision='debit' THEN
     SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)::bigint INTO v_balance
       FROM public.bank_ledger_entries WHERE wallet_id=v_wallet.id;
     SELECT coalesce(sum(amount_minor),0)::bigint INTO v_reserved FROM public.bank_transactions
       WHERE from_wallet_id=v_wallet.id AND type IN ('admin_funding','admin_adjustment') AND status='pending';
     IF v_balance-v_reserved<v_amount THEN RAISE EXCEPTION 'insufficient available balance' USING ERRCODE='55000'; END IF;
   END IF;
   v_source_tx:=gen_random_uuid();
   INSERT INTO public.bank_transactions(id,reference,idempotency_key,initiated_by_user_id,from_user_id,to_user_id,from_wallet_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,counterparty,description,admin_reference,mode,transaction_date)
    VALUES(v_source_tx,'ADJ-'||substr(v_source_tx::text,1,8),p_payload->>'idempotencyKey',p_actor,
      CASE WHEN v_decision='debit' THEN v_user_id ELSE NULL END,CASE WHEN v_decision='credit' THEN v_user_id ELSE NULL END,
      CASE WHEN v_decision='debit' THEN v_wallet.id ELSE NULL END,CASE WHEN v_decision='credit' THEN v_wallet.id ELSE NULL END,
      'admin_funding','pending',(p_payload->>'currency')::public.bank_currency_code,v_amount,0,left(p_payload->>'senderName',120),left(p_payload->>'description',240),
      nullif(left(p_payload->>'internalReference',120),''),'internal_ledger',current_date);
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_user_id,'request_admin_funding',left('Funding adjustment pending second-admin review: '||v_decision||' '||v_amount||' '||(p_payload->>'currency')||'. '||v_reason,500));
   RETURN jsonb_build_object('transactionId',v_source_tx,'reference','ADJ-'||substr(v_source_tx::text,1,8),'status','pending','requiresSecondApproval',true);
 END IF;

 IF p_action='process_transfer' THEN
   SELECT * INTO v_tx FROM public.bank_transactions WHERE id=p_target FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found' USING ERRCODE='P0002'; END IF;
   IF v_tx.type<>'external_transfer' OR v_tx.status<>'pending' OR v_tx.from_wallet_id IS NULL OR v_tx.from_user_id IS NULL THEN
     RAISE EXCEPTION 'only pending transfer requests with a source wallet can be processed' USING ERRCODE='55000'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_ledger_entries WHERE transaction_id=v_tx.id) THEN
     RAISE EXCEPTION 'transfer already has ledger postings' USING ERRCODE='23505'; END IF;
   SELECT * INTO v_user FROM public.bank_users WHERE id=v_tx.from_user_id FOR UPDATE;
   SELECT * INTO v_wallet FROM public.bank_wallets WHERE id=v_tx.from_wallet_id FOR UPDATE;
   IF NOT FOUND OR v_wallet.user_id<>v_tx.from_user_id OR v_wallet.status<>'active' OR NOT v_wallet.transfers_enabled OR v_user.account_status<>'active' THEN
     RAISE EXCEPTION 'source account or wallet is unavailable' USING ERRCODE='55000'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_tx.from_user_id
      AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id) AND r.status='active'
      AND r.effective_at<=now() AND (r.expires_at IS NULL OR r.expires_at>now())
      AND r.restriction_type IN ('suspend_user','restrict_outgoing_transfers','restrict_withdrawals','freeze_wallet','under_review','read_only')) THEN
     RAISE EXCEPTION 'transfer restricted' USING ERRCODE='42501'; END IF;
   v_amount:=v_tx.amount_minor+coalesce(v_tx.fee_minor,0);
   SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)::bigint
     INTO v_balance FROM public.bank_ledger_entries WHERE wallet_id=v_wallet.id;
   SELECT coalesce(sum(amount_minor+fee_minor),0)::bigint INTO v_reserved FROM public.bank_transactions
     WHERE from_wallet_id=v_wallet.id AND type='external_transfer' AND status='pending' AND id<>v_tx.id;
   IF v_balance-v_reserved<v_amount THEN RAISE EXCEPTION 'insufficient available balance' USING ERRCODE='55000'; END IF;
   INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
    VALUES(v_tx.id,v_wallet.id,'wallet:'||v_wallet.id,v_tx.currency,'debit',v_amount),
          (v_tx.id,NULL,'internal:transfer-clearing:'||v_tx.currency,v_tx.currency,'credit',v_amount);
   UPDATE public.bank_transactions SET status='completed' WHERE id=v_tx.id RETURNING * INTO v_tx;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_tx.from_user_id,'process_internal_transfer',left('Transaction '||v_tx.reference||': '||v_reason||'. pending -> completed',500));
   RETURN jsonb_build_object('transactionId',v_tx.id,'reference',v_tx.reference,'status',v_tx.status);
 END IF;

 IF p_action='review_funding' THEN
   SELECT * INTO v_tx FROM public.bank_transactions WHERE id=p_target FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'funding request not found' USING ERRCODE='P0002'; END IF;
   IF v_tx.type NOT IN ('admin_funding','admin_adjustment') OR v_tx.status<>'pending' OR v_tx.initiated_by_user_id=p_actor THEN
     RAISE EXCEPTION 'funding request is not eligible for independent review' USING ERRCODE='55000'; END IF;
   v_decision:=p_payload->>'decision';
   IF v_decision NOT IN ('approve','reject') THEN RAISE EXCEPTION 'invalid review decision' USING ERRCODE='22023'; END IF;
   v_is_debit:=v_tx.from_wallet_id IS NOT NULL;
   IF coalesce(v_tx.from_wallet_id,v_tx.to_wallet_id) IS NULL OR coalesce(v_tx.from_user_id,v_tx.to_user_id) IS NULL THEN
     RAISE EXCEPTION 'funding request lacks wallet or customer' USING ERRCODE='22023'; END IF;
   SELECT * INTO v_user FROM public.bank_users WHERE id=coalesce(v_tx.from_user_id,v_tx.to_user_id) FOR UPDATE;
   SELECT * INTO v_wallet FROM public.bank_wallets WHERE id=coalesce(v_tx.from_wallet_id,v_tx.to_wallet_id) FOR UPDATE;
   IF NOT FOUND OR v_wallet.user_id<>v_user.id OR v_wallet.currency<>v_tx.currency OR v_user.account_status<>'active' THEN
     RAISE EXCEPTION 'funding wallet or customer unavailable' USING ERRCODE='55000'; END IF;
   IF v_decision='approve' AND EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_user.id
     AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id) AND r.status='active' AND r.effective_at<=now()
     AND (r.expires_at IS NULL OR r.expires_at>now())
     AND r.restriction_type IN ('suspend_user','restrict_deposits','restrict_withdrawals','freeze_wallet','under_review','read_only')) THEN
     RAISE EXCEPTION 'funding restricted' USING ERRCODE='42501'; END IF;
   IF v_decision='approve' AND v_is_debit THEN
     SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)::bigint INTO v_balance
       FROM public.bank_ledger_entries WHERE wallet_id=v_wallet.id;
     SELECT coalesce(sum(amount_minor),0)::bigint INTO v_reserved FROM public.bank_transactions
       WHERE from_wallet_id=v_wallet.id AND type IN ('admin_funding','admin_adjustment') AND status='pending' AND id<>v_tx.id;
     IF v_balance-v_reserved<v_tx.amount_minor OR v_wallet.status<>'active' THEN
       RAISE EXCEPTION 'reserved debit balance unavailable' USING ERRCODE='55000'; END IF;
   END IF;
   IF v_decision='approve' THEN
     INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
      VALUES(v_tx.id,NULL,'internal:balance-adjustment:'||v_tx.currency,v_tx.currency,CASE WHEN v_is_debit THEN 'credit' ELSE 'debit' END,v_tx.amount_minor),
            (v_tx.id,v_wallet.id,'wallet:'||v_wallet.id,v_tx.currency,CASE WHEN v_is_debit THEN 'debit' ELSE 'credit' END,v_tx.amount_minor);
   END IF;
   UPDATE public.bank_transactions SET status=CASE WHEN v_decision='approve' THEN 'completed'::public.bank_transaction_status ELSE 'failed'::public.bank_transaction_status END
    WHERE id=v_tx.id RETURNING * INTO v_tx;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_user.id,CASE WHEN v_decision='approve' THEN 'approve_admin_funding' ELSE 'reject_admin_funding' END,left('Funding '||v_tx.reference||': '||v_decision||'. '||v_reason,500));
   RETURN jsonb_build_object('transactionId',v_tx.id,'reference',v_tx.reference,'status',v_tx.status,'decision',v_decision);
 END IF;

 IF p_action='correct_transaction' THEN
   SELECT * INTO v_tx FROM public.bank_transactions WHERE id=p_target FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'transaction not found' USING ERRCODE='P0002'; END IF;
   IF v_tx.status IN ('completed','reversed') THEN RAISE EXCEPTION 'posted financial history is immutable; use a compensating reversal' USING ERRCODE='55000'; END IF;
   UPDATE public.bank_transactions SET
     transaction_date=CASE WHEN p_payload?'transactionDate' THEN nullif(p_payload->>'transactionDate','')::date ELSE transaction_date END,
     description=CASE WHEN p_payload?'description' THEN left(btrim(p_payload->>'description'),240) ELSE description END,
     admin_notes=CASE WHEN p_payload?'adminNotes' THEN left(nullif(btrim(p_payload->>'adminNotes'),''),1000) ELSE admin_notes END,
     correction_reason=left(v_reason,500)
    WHERE id=v_tx.id RETURNING * INTO v_tx;
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,coalesce(v_tx.from_user_id,v_tx.to_user_id,p_actor),'admin_correct_transaction_metadata',left('Transaction '||v_tx.reference||': '||v_reason,500));
   RETURN jsonb_build_object('transactionId',v_tx.id,'reference',v_tx.reference,'transactionDate',v_tx.transaction_date,'description',v_tx.description,'adminNotes',v_tx.admin_notes);
 END IF;

 IF p_action='convert_wallet' THEN
   IF p_payload->>'walletId' IS NULL OR p_payload->>'expectedBalanceMinor' !~ '^[0-9]{1,18}$'
     OR p_payload->>'rate' IS NULL OR (p_payload->>'rate')::numeric<=0 OR (p_payload->>'rate')::numeric>1000000000
     OR length(coalesce(p_payload->>'idempotencyKey','')) NOT BETWEEN 8 AND 100 THEN
     RAISE EXCEPTION 'invalid wallet conversion request' USING ERRCODE='22023'; END IF;
   v_rate:=(p_payload->>'rate')::numeric;
   SELECT * INTO v_wallet FROM public.bank_wallets WHERE id=(p_payload->>'walletId')::uuid FOR UPDATE;
   IF NOT FOUND OR v_wallet.currency='USD' OR v_wallet.status<>'active' THEN RAISE EXCEPTION 'source wallet unavailable' USING ERRCODE='55000'; END IF;
   SELECT * INTO v_user FROM public.bank_users WHERE id=v_wallet.user_id FOR UPDATE;
   IF v_user.account_status<>'active' OR EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=v_user.id
      AND (r.wallet_id IS NULL OR r.wallet_id=v_wallet.id) AND r.status='active' AND r.effective_at<=now()
      AND (r.expires_at IS NULL OR r.expires_at>now())
      AND r.restriction_type IN ('suspend_user','restrict_outgoing_transfers','restrict_withdrawals','restrict_deposits','freeze_wallet','under_review','read_only')) THEN
      RAISE EXCEPTION 'account or wallet restricted' USING ERRCODE='42501'; END IF;
   SELECT * INTO v_target_wallet FROM public.bank_wallets WHERE user_id=v_wallet.user_id AND currency='USD' FOR UPDATE;
   IF NOT FOUND OR v_target_wallet.status<>'active' THEN RAISE EXCEPTION 'active USD wallet required' USING ERRCODE='55000'; END IF;
   SELECT coalesce(sum(CASE WHEN side='credit' THEN amount_minor ELSE -amount_minor END),0)::bigint INTO v_balance
    FROM public.bank_ledger_entries WHERE wallet_id=v_wallet.id;
   IF v_balance<=0 OR v_balance::text<>p_payload->>'expectedBalanceMinor' THEN
     RAISE EXCEPTION 'source balance changed; refresh conversion preview' USING ERRCODE='40001'; END IF;
   IF EXISTS(SELECT 1 FROM public.bank_transactions WHERE idempotency_key IN
     ('dutstar-fx:'||(p_payload->>'idempotencyKey')||':src','dutstar-fx:'||(p_payload->>'idempotencyKey')||':usd')) THEN
     RAISE EXCEPTION 'conversion idempotency key already used' USING ERRCODE='23505'; END IF;
   v_target_amount:=round(v_balance*v_rate)::bigint;
   IF v_target_amount<=0 THEN RAISE EXCEPTION 'converted amount rounds to zero' USING ERRCODE='22023'; END IF;
   v_source_tx:=gen_random_uuid(); v_target_tx:=gen_random_uuid();
   INSERT INTO public.bank_transactions(id,reference,idempotency_key,initiated_by_user_id,from_user_id,from_wallet_id,type,status,currency,amount_minor,fee_minor,description,admin_reference,mode,transaction_date)
    VALUES(v_source_tx,'FXS-'||substr(v_source_tx::text,1,8),'dutstar-fx:'||(p_payload->>'idempotencyKey')||':src',p_actor,v_user.id,v_wallet.id,'exchange_request','completed',v_wallet.currency,v_balance,0,'Legacy wallet currency conversion','USD conversion','internal_ledger',current_date);
   INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
    VALUES(v_source_tx,v_wallet.id,'wallet:'||v_wallet.id,v_wallet.currency,'debit',v_balance),
          (v_source_tx,NULL,'internal:fx-clearing:'||v_wallet.currency,v_wallet.currency,'credit',v_balance);
   INSERT INTO public.bank_transactions(id,reference,idempotency_key,initiated_by_user_id,to_user_id,to_wallet_id,type,status,currency,amount_minor,fee_minor,description,admin_reference,mode,transaction_date)
    VALUES(v_target_tx,'FXU-'||substr(v_target_tx::text,1,8),'dutstar-fx:'||(p_payload->>'idempotencyKey')||':usd',p_actor,v_user.id,v_target_wallet.id,'exchange_request','completed','USD',v_target_amount,0,'Legacy wallet currency conversion','Source '||v_wallet.currency,'internal_ledger',current_date);
   INSERT INTO public.bank_ledger_entries(transaction_id,wallet_id,account_code,currency,side,amount_minor)
    VALUES(v_target_tx,NULL,'internal:fx-clearing:USD','USD','debit',v_target_amount),
          (v_target_tx,v_target_wallet.id,'wallet:'||v_target_wallet.id,'USD','credit',v_target_amount);
   INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES(p_actor,v_user.id,'convert_legacy_wallet_currency',left(v_wallet.currency||' -> USD at rate '||v_rate||'; '||v_reason,500));
   RETURN jsonb_build_object('sourceTransactionId',v_source_tx,'targetTransactionId',v_target_tx,'sourceAmountMinor',v_balance::text,'targetAmountMinor',v_target_amount::text,'rate',v_rate);
 END IF;
 RAISE EXCEPTION 'unsupported finance mutation' USING ERRCODE='22023';
END; $$;

ALTER FUNCTION private.dutstar_admin_finance_mutation_v1(text,text,uuid,jsonb) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_finance_mutation_v1(text,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_finance_mutation_v1(text,text,uuid,jsonb) TO dutstar_admin_write;
COMMIT;
