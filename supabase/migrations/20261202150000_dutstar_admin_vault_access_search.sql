-- Bounded, read-only customer search for the administrator Private Vault access page.
-- The Worker performs Clerk allowlist and admin:vault:read permission checks first.
BEGIN;

GRANT SELECT (id,email,customer_id,first_name,last_name,vault_subscription_status,
              vault_subscription_expires_at,created_at)
  ON public.bank_users TO dutstar_admin_fn;
DROP POLICY IF EXISTS dutstar_admin_fn_vault_access_customer_read ON public.bank_users;
CREATE POLICY dutstar_admin_fn_vault_access_customer_read
  ON public.bank_users FOR SELECT TO dutstar_admin_fn USING (true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_vault_access_search_v1(p_search text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=''
AS $function$
DECLARE v_payload jsonb;
BEGIN
  IF p_search IS NULL OR length(btrim(p_search)) NOT BETWEEN 2 AND 100 THEN
    RAISE EXCEPTION 'invalid Vault access search' USING ERRCODE='22023';
  END IF;

  SELECT jsonb_build_object(
    'items', COALESCE(jsonb_agg(jsonb_build_object(
      'userId', q.user_id,
      'email', q.email,
      'customerId', q.customer_id,
      'firstName', q.first_name,
      'lastName', q.last_name,
      'subscriptionStatus', q.subscription_status,
      'subscriptionActive', q.subscription_active,
      'subscriptionExpiresAt', q.subscription_expires_at,
      'adminGrantActive', q.admin_grant_active,
      'adminGrantAt', q.admin_grant_at,
      'adminGrantExpiresAt', q.admin_grant_expires_at,
      'adminGrantByUserId', q.admin_grant_by_user_id,
      'adminGrantReason', q.admin_grant_reason,
      'accessActive', (q.admin_grant_active OR q.subscription_active),
      'accessSource', CASE
        WHEN q.admin_grant_active THEN 'admin_grant'
        WHEN q.subscription_active THEN 'paystack_subscription'
        ELSE 'none'
      END
    ) ORDER BY q.created_at DESC), '[]'::jsonb)
  ) INTO v_payload
  FROM (
    SELECT
      u.id AS user_id,
      u.email,
      u.customer_id,
      u.first_name,
      u.last_name,
      CASE
        WHEN u.vault_subscription_status = 'active'
             AND (u.vault_subscription_expires_at IS NULL OR u.vault_subscription_expires_at > now())
          THEN 'active'
        WHEN u.vault_subscription_status = 'active' THEN 'expired'
        ELSE COALESCE(u.vault_subscription_status::text, 'inactive')
      END AS subscription_status,
      (u.vault_subscription_status = 'active'
       AND u.vault_subscription_expires_at IS NOT NULL
       AND u.vault_subscription_expires_at > now()) AS subscription_active,
      u.vault_subscription_expires_at AS subscription_expires_at,
      (e.user_id IS NOT NULL AND (e.expires_at IS NULL OR e.expires_at > now())) AS admin_grant_active,
      e.granted_at AS admin_grant_at,
      e.expires_at AS admin_grant_expires_at,
      e.granted_by_user_id AS admin_grant_by_user_id,
      e.reason AS admin_grant_reason,
      u.created_at
    FROM public.bank_users u
    LEFT JOIN public.bank_vault_admin_entitlements e ON e.user_id = u.id
    WHERE u.email ILIKE '%' || btrim(p_search) || '%'
       OR u.customer_id ILIKE '%' || btrim(p_search) || '%'
       OR u.id ILIKE '%' || btrim(p_search) || '%'
    ORDER BY u.created_at DESC
    LIMIT 25
  ) q;

  RETURN v_payload;
END;
$function$;

GRANT dutstar_admin_fn TO postgres;
SET ROLE dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_vault_access_search_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_vault_access_search_v1(text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_write;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_vault_access_search_v1(text)
  TO dutstar_admin_read;
RESET ROLE;
REVOKE dutstar_admin_fn FROM postgres;

COMMIT;
