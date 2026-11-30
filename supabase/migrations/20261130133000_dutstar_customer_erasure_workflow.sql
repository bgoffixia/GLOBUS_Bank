-- Staged, independently approved customer-data erasure workflow.
-- This migration creates workflow metadata only; it does not erase customers.
CREATE TABLE IF NOT EXISTS private.dutstar_customer_erasure_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_user_id text NOT NULL REFERENCES public.bank_users(id) ON DELETE RESTRICT,
  requested_by_user_id text NOT NULL,
  requested_by_email text NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 10 AND 500),
  status text NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval','approved','blocked_legal_hold','completed','failed','cancelled')),
  legal_hold boolean NOT NULL DEFAULT false,
  approved_by_user_id text,
  approved_by_email text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (approved_by_user_id IS NULL OR approved_by_user_id <> requested_by_user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS dutstar_one_open_erasure_request_per_customer
  ON private.dutstar_customer_erasure_requests(target_user_id)
  WHERE status IN ('pending_approval','approved','blocked_legal_hold');

ALTER TABLE private.dutstar_customer_erasure_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.dutstar_customer_erasure_requests FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read, dutstar_admin_write;
GRANT SELECT, INSERT, UPDATE ON private.dutstar_customer_erasure_requests TO dutstar_admin_fn;
GRANT USAGE ON SCHEMA private TO dutstar_admin_fn;
CREATE POLICY dutstar_admin_fn_erasure_workflow_access
  ON private.dutstar_customer_erasure_requests
  FOR ALL TO dutstar_admin_fn
  USING (true) WITH CHECK (true);
-- Grant only the customer identifier lookup and the audit columns this
-- fixed-purpose SECURITY DEFINER function needs.
GRANT SELECT (id) ON public.bank_users TO dutstar_admin_fn;
CREATE POLICY dutstar_admin_fn_erasure_customer_lookup
  ON public.bank_users
  FOR SELECT TO dutstar_admin_fn
  USING (true);
GRANT INSERT (actor_user_id, target_user_id, action, reason)
  ON public.bank_audit_logs TO dutstar_admin_fn;
CREATE POLICY dutstar_admin_fn_erasure_audit_insert
  ON public.bank_audit_logs
  FOR INSERT TO dutstar_admin_fn
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION private.dutstar_customer_erasure_action_v1(
  p_action text,
  p_actor_user_id text,
  p_actor_email text,
  p_target_user_id text DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_request_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_request private.dutstar_customer_erasure_requests%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL OR length(p_actor_user_id) < 1 OR length(p_actor_user_id) > 128
     OR p_actor_email IS NULL OR length(p_actor_email) > 320 THEN
    RAISE EXCEPTION 'invalid actor' USING ERRCODE = '22023';
  END IF;

  IF p_action = 'request' THEN
    IF p_target_user_id IS NULL OR length(p_target_user_id) < 1 OR length(p_target_user_id) > 128
       OR p_target_user_id = p_actor_user_id OR p_reason IS NULL
       OR length(btrim(p_reason)) < 10 OR length(p_reason) > 500 THEN
      RAISE EXCEPTION 'invalid erasure request' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.bank_users u WHERE u.id = p_target_user_id) THEN
      RAISE EXCEPTION 'customer not found' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO private.dutstar_customer_erasure_requests
      (target_user_id, requested_by_user_id, requested_by_email, reason)
    VALUES (p_target_user_id, p_actor_user_id, lower(p_actor_email), btrim(p_reason))
    RETURNING * INTO v_request;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES (p_actor_user_id,p_target_user_id,'customer_personal_data_erasure_requested',
      left('Erasure request ' || v_request.id::text || ': ' || btrim(p_reason),500));
    RETURN jsonb_build_object('requestId',v_request.id,'targetUserId',v_request.target_user_id,
      'status',v_request.status,'legalHold',v_request.legal_hold,'requestedAt',v_request.created_at);
  ELSIF p_action = 'list' THEN
    RETURN jsonb_build_object('requests', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'requestId', r.id, 'targetUserId', r.target_user_id, 'reason', r.reason,
        'status', r.status, 'legalHold', r.legal_hold,
        'requestedByEmail', r.requested_by_email, 'requestedAt', r.created_at,
        'approvedByEmail', r.approved_by_email, 'approvedAt', r.approved_at
      ) ORDER BY r.created_at DESC)
      FROM (
        SELECT * FROM private.dutstar_customer_erasure_requests ORDER BY created_at DESC LIMIT 100
      ) r
    ), '[]'::jsonb));
  ELSIF p_action = 'set_hold' OR p_action = 'release_hold' THEN
    SELECT * INTO v_request FROM private.dutstar_customer_erasure_requests WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'request not found' USING ERRCODE = 'P0002'; END IF;
    IF v_request.status NOT IN ('pending_approval','approved','blocked_legal_hold') THEN
      RAISE EXCEPTION 'request is not actionable' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR length(btrim(p_reason)) < 10 OR length(p_reason) > 500 THEN
      RAISE EXCEPTION 'hold reason required' USING ERRCODE = '22023';
    END IF;
    IF p_action = 'set_hold' THEN
      UPDATE private.dutstar_customer_erasure_requests SET legal_hold=true, status='blocked_legal_hold', updated_at=now()
      WHERE id=v_request.id RETURNING * INTO v_request;
    ELSE
      IF NOT v_request.legal_hold THEN RAISE EXCEPTION 'no legal hold is active' USING ERRCODE = '22023'; END IF;
      UPDATE private.dutstar_customer_erasure_requests SET legal_hold=false, status='pending_approval', updated_at=now()
      WHERE id=v_request.id RETURNING * INTO v_request;
    END IF;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES (p_actor_user_id,v_request.target_user_id,
      CASE WHEN p_action='set_hold' THEN 'customer_erasure_legal_hold_applied' ELSE 'customer_erasure_legal_hold_released' END,
      left('Erasure request ' || v_request.id::text || ': ' || btrim(p_reason),500));
    RETURN jsonb_build_object('requestId',v_request.id,'targetUserId',v_request.target_user_id,
      'status',v_request.status,'legalHold',v_request.legal_hold,'updatedAt',v_request.updated_at);
  ELSIF p_action = 'approve' THEN
    SELECT * INTO v_request FROM private.dutstar_customer_erasure_requests
      WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'request not found' USING ERRCODE = 'P0002'; END IF;
    IF v_request.requested_by_user_id = p_actor_user_id THEN
      RAISE EXCEPTION 'independent approval required' USING ERRCODE = '42501';
    END IF;
    IF v_request.legal_hold OR v_request.status = 'blocked_legal_hold' THEN
      RAISE EXCEPTION 'legal hold blocks erasure' USING ERRCODE = '55000';
    END IF;
    IF v_request.status <> 'pending_approval' THEN
      RAISE EXCEPTION 'request is not pending approval' USING ERRCODE = '22023';
    END IF;
    UPDATE private.dutstar_customer_erasure_requests SET
      status='approved', approved_by_user_id=p_actor_user_id,
      approved_by_email=lower(p_actor_email), approved_at=now(), updated_at=now()
      WHERE id=v_request.id RETURNING * INTO v_request;
    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES (p_actor_user_id,v_request.target_user_id,'customer_personal_data_erasure_approved',
      'Independent approval for erasure request ' || v_request.id::text);
    RETURN jsonb_build_object('requestId',v_request.id,'targetUserId',v_request.target_user_id,
      'status',v_request.status,'approvedAt',v_request.approved_at);
  ELSE
    RAISE EXCEPTION 'unsupported erasure action' USING ERRCODE = '22023';
  END IF;
END;
$$;

ALTER FUNCTION private.dutstar_customer_erasure_action_v1(text,text,text,text,text,uuid) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_customer_erasure_action_v1(text,text,text,text,text,uuid) FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_customer_erasure_action_v1(text,text,text,text,text,uuid) TO dutstar_admin_write;
