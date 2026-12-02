-- Private Vault file metadata and permission-gated administrator entitlement lifecycle.
-- File bytes are client-encrypted before they reach the private R2 bucket.
BEGIN;

CREATE TABLE IF NOT EXISTS public.bank_vault_private_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES public.bank_users(id) ON DELETE CASCADE,
  file_name text NOT NULL,
  mime_type text NOT NULL DEFAULT 'application/octet-stream',
  size_bytes bigint NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  object_key text NOT NULL UNIQUE,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS bank_vault_private_files_owner_created_idx
  ON public.bank_vault_private_files(user_id,created_at DESC) WHERE deleted_at IS NULL;

ALTER TABLE public.bank_vault_private_files ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dutstar_api_vault_private_files_owner_select ON public.bank_vault_private_files;
CREATE POLICY dutstar_api_vault_private_files_owner_select ON public.bank_vault_private_files
  FOR SELECT TO dutstar_api USING (user_id=private.dutstar_current_clerk_user_id());
DROP POLICY IF EXISTS dutstar_api_vault_private_files_owner_insert ON public.bank_vault_private_files;
CREATE POLICY dutstar_api_vault_private_files_owner_insert ON public.bank_vault_private_files
  FOR INSERT TO dutstar_api WITH CHECK (user_id=private.dutstar_current_clerk_user_id());
DROP POLICY IF EXISTS dutstar_api_vault_private_files_owner_update ON public.bank_vault_private_files;
CREATE POLICY dutstar_api_vault_private_files_owner_update ON public.bank_vault_private_files
  FOR UPDATE TO dutstar_api USING (user_id=private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id=private.dutstar_current_clerk_user_id());

GRANT SELECT (id,user_id,file_name,mime_type,size_bytes,object_key,sha256,created_at,deleted_at),
      INSERT (id,user_id,file_name,mime_type,size_bytes,object_key,sha256,created_at),
      UPDATE (deleted_at)
  ON public.bank_vault_private_files TO dutstar_api;

ALTER TABLE public.bank_vault_admin_entitlements ADD COLUMN IF NOT EXISTS expires_at timestamptz;

GRANT SELECT (user_id,granted_by_user_id,reason,granted_at,expires_at),
      INSERT (user_id,granted_by_user_id,reason,granted_at,expires_at),
      UPDATE (granted_by_user_id,reason,granted_at,expires_at),
      DELETE ON public.bank_vault_admin_entitlements TO dutstar_admin_fn;
DROP POLICY IF EXISTS dutstar_admin_fn_vault_entitlement_manage ON public.bank_vault_admin_entitlements;
CREATE POLICY dutstar_admin_fn_vault_entitlement_manage ON public.bank_vault_admin_entitlements
  FOR ALL TO dutstar_admin_fn USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_vault_entitlement_grant_v1(
  p_actor_user_id text,p_target_user_id text,p_reason text,p_expires_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_user_id text;
BEGIN
  IF p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128
     OR p_target_user_id IS NULL OR length(p_target_user_id) NOT BETWEEN 1 AND 128
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500
     OR (p_expires_at IS NOT NULL AND p_expires_at <= now()) THEN
    RAISE EXCEPTION 'invalid Vault entitlement grant' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.bank_users WHERE id=p_target_user_id) THEN
    RAISE EXCEPTION 'customer not found' USING ERRCODE='P0002';
  END IF;
  INSERT INTO public.bank_vault_admin_entitlements(user_id,granted_by_user_id,reason,granted_at,expires_at)
  VALUES(p_target_user_id,p_actor_user_id,btrim(p_reason),now(),p_expires_at)
  ON CONFLICT(user_id) DO UPDATE SET granted_by_user_id=excluded.granted_by_user_id,
    reason=excluded.reason,granted_at=now(),expires_at=excluded.expires_at;
  INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
  VALUES(p_actor_user_id,p_target_user_id,'vault_entitlement_granted',btrim(p_reason));
  RETURN jsonb_build_object('userId',p_target_user_id,'granted',true,'expiresAt',p_expires_at);
END;
$function$;

CREATE OR REPLACE FUNCTION private.dutstar_admin_vault_entitlement_revoke_v1(
  p_actor_user_id text,p_target_user_id text,p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_deleted text;
BEGIN
  IF p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128
     OR p_target_user_id IS NULL OR length(p_target_user_id) NOT BETWEEN 1 AND 128
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'invalid Vault entitlement revocation' USING ERRCODE='22023';
  END IF;
  DELETE FROM public.bank_vault_admin_entitlements WHERE user_id=p_target_user_id
  RETURNING user_id INTO v_deleted;
  IF v_deleted IS NULL THEN RAISE EXCEPTION 'Vault entitlement not found' USING ERRCODE='P0002'; END IF;
  INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
  VALUES(p_actor_user_id,p_target_user_id,'vault_entitlement_revoked',btrim(p_reason));
  RETURN jsonb_build_object('userId',p_target_user_id,'revoked',true);
END;
$function$;

GRANT dutstar_admin_fn TO postgres;
SET ROLE dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_vault_entitlement_grant_v1(text,text,text,timestamptz) OWNER TO dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_vault_entitlement_revoke_v1(text,text,text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_vault_entitlement_grant_v1(text,text,text,timestamptz) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read;
REVOKE ALL ON FUNCTION private.dutstar_admin_vault_entitlement_revoke_v1(text,text,text) FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_vault_entitlement_grant_v1(text,text,text,timestamptz) TO dutstar_admin_write;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_vault_entitlement_revoke_v1(text,text,text) TO dutstar_admin_write;
RESET ROLE;
REVOKE dutstar_admin_fn FROM postgres;

COMMIT;
