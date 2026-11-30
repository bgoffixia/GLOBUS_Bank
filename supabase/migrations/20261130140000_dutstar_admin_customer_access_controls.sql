-- Fixed-purpose administrator customer access-control mutation.
-- The function updates only the three legacy access flags and writes an audit record.
GRANT SELECT (id, testing_mode_disabled, transfer_access_granted, support_access_granted) ON public.bank_users TO dutstar_admin_fn;
GRANT UPDATE (testing_mode_disabled, transfer_access_granted, support_access_granted, updated_at)
  ON public.bank_users TO dutstar_admin_fn;
GRANT INSERT (actor_user_id, target_user_id, action, reason)
  ON public.bank_audit_logs TO dutstar_admin_fn;

CREATE POLICY dutstar_admin_fn_customer_access_lookup
  ON public.bank_users FOR SELECT TO dutstar_admin_fn USING (true);
CREATE POLICY dutstar_admin_fn_customer_access_update
  ON public.bank_users FOR UPDATE TO dutstar_admin_fn USING (true) WITH CHECK (true);
CREATE POLICY dutstar_admin_fn_customer_access_audit_insert
  ON public.bank_audit_logs FOR INSERT TO dutstar_admin_fn WITH CHECK (true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_customer_access_update_v1(
  p_actor_user_id text,
  p_target_user_id text,
  p_testing_mode_disabled boolean,
  p_transfer_access_granted boolean,
  p_support_access_granted boolean,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row record;
BEGIN
  IF p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128
     OR p_target_user_id IS NULL OR length(p_target_user_id) NOT BETWEEN 1 AND 128
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500
     OR p_testing_mode_disabled IS NULL OR p_transfer_access_granted IS NULL
     OR p_support_access_granted IS NULL THEN
    RAISE EXCEPTION 'invalid customer access-control request' USING ERRCODE = '22023';
  END IF;
  IF p_actor_user_id = p_target_user_id THEN
    RAISE EXCEPTION 'self access-control changes are not permitted' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.bank_users WHERE id = p_target_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'customer not found' USING ERRCODE = 'P0002'; END IF;
  UPDATE public.bank_users SET
    testing_mode_disabled = p_testing_mode_disabled,
    transfer_access_granted = p_transfer_access_granted,
    support_access_granted = p_support_access_granted,
    updated_at = now()
  WHERE id = p_target_user_id
  RETURNING id, testing_mode_disabled, transfer_access_granted, support_access_granted INTO v_row;
  INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
  VALUES (p_actor_user_id,p_target_user_id,'update_customer_access_controls',
    left(btrim(p_reason) || ' Support access grants dedicated support-thread access only; it does not grant Private Vault access.',500));
  RETURN jsonb_build_object(
    'userId',v_row.id,
    'testingModeDisabled',v_row.testing_mode_disabled,
    'transferAccessGranted',v_row.transfer_access_granted,
    'supportAccessGranted',v_row.support_access_granted
  );
END;
$$;
ALTER FUNCTION private.dutstar_admin_customer_access_update_v1(text,text,boolean,boolean,boolean,text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_access_update_v1(text,text,boolean,boolean,boolean,text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_access_update_v1(text,text,boolean,boolean,boolean,text)
  TO dutstar_admin_write;
