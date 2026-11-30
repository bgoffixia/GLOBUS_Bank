-- Fixed-purpose, bounded admin restrictions reader.
-- The Worker verifies Clerk identity and a dedicated security-admin permission.
-- The database role can execute this function but cannot directly read tables.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_fn')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_read') THEN
    RAISE EXCEPTION 'DUTSTAR admin read roles must be provisioned first';
  END IF;
END
$$;

GRANT SELECT (
  id, user_id, wallet_id, restriction_type, status, reason, effective_at,
  expires_at, internal_notes, created_by_user_id, removed_by_user_id,
  removed_at, removal_reason, created_at
) ON public.bank_restrictions TO dutstar_admin_fn;

GRANT SELECT (id, email, customer_id, first_name, last_name)
  ON public.bank_users TO dutstar_admin_fn;

GRANT SELECT (id, currency)
  ON public.bank_wallets TO dutstar_admin_fn;

ALTER TABLE public.bank_restrictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_wallets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dutstar_admin_fn_restrictions_read ON public.bank_restrictions;
CREATE POLICY dutstar_admin_fn_restrictions_read ON public.bank_restrictions
  FOR SELECT TO dutstar_admin_fn USING (true);

DROP POLICY IF EXISTS dutstar_admin_fn_restriction_users_read ON public.bank_users;
CREATE POLICY dutstar_admin_fn_restriction_users_read ON public.bank_users
  FOR SELECT TO dutstar_admin_fn USING (true);

DROP POLICY IF EXISTS dutstar_admin_fn_restriction_wallets_read ON public.bank_wallets;
CREATE POLICY dutstar_admin_fn_restriction_wallets_read ON public.bank_wallets
  FOR SELECT TO dutstar_admin_fn USING (true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_restrictions_read_v1(
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25,
  p_type text DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_search text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_page integer := greatest(coalesce(p_page, 1), 1);
  v_size integer := least(greatest(coalesce(p_page_size, 25), 1), 100);
  v_type text := nullif(left(trim(coalesce(p_type, '')), 48), '');
  v_status text := nullif(left(trim(coalesce(p_status, '')), 16), '');
  v_search text := nullif(left(trim(coalesce(p_search, '')), 100), '');
  v_total integer;
  v_items jsonb;
BEGIN
  SELECT count(*)::integer
    INTO v_total
    FROM public.bank_restrictions r
    LEFT JOIN public.bank_users customer ON customer.id = r.user_id
    LEFT JOIN public.bank_wallets wallet ON wallet.id = r.wallet_id
   WHERE (v_type IS NULL OR r.restriction_type::text = v_type)
     AND (
       v_search IS NULL
       OR coalesce(r.reason, '') ILIKE '%' || v_search || '%'
       OR coalesce(r.internal_notes, '') ILIKE '%' || v_search || '%'
       OR r.wallet_id::text ILIKE '%' || v_search || '%'
       OR coalesce(customer.email, '') ILIKE '%' || v_search || '%'
       OR coalesce(customer.customer_id, '') ILIKE '%' || v_search || '%'
       OR coalesce(customer.first_name, '') ILIKE '%' || v_search || '%'
       OR coalesce(customer.last_name, '') ILIKE '%' || v_search || '%'
     )
     AND (
       v_status IS NULL
       OR (v_status = 'removed' AND r.status = 'removed')
       OR (v_status = 'scheduled' AND r.status = 'active' AND r.effective_at > now())
       OR (v_status = 'expired' AND r.status = 'active' AND r.expires_at <= now())
       OR (v_status = 'active' AND r.status = 'active'
           AND r.effective_at <= now()
           AND (r.expires_at IS NULL OR r.expires_at > now()))
     );

  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'id', page_rows.id,
      'userId', page_rows.user_id,
      'customerId', page_rows.customer_id,
      'userName', coalesce(nullif(trim(concat_ws(' ', page_rows.customer_first_name, page_rows.customer_last_name)), ''), 'Globus member'),
      'email', page_rows.customer_email,
      'walletId', page_rows.wallet_id,
      'walletCurrency', page_rows.wallet_currency,
      'type', page_rows.restriction_type,
      'status', CASE
        WHEN page_rows.status = 'removed' THEN 'removed'
        WHEN page_rows.effective_at > now() THEN 'scheduled'
        WHEN page_rows.expires_at IS NOT NULL AND page_rows.expires_at <= now() THEN 'expired'
        ELSE 'active'
      END,
      'reason', page_rows.reason,
      'effectiveAt', page_rows.effective_at,
      'expiresAt', page_rows.expires_at,
      'internalNotes', page_rows.internal_notes,
      'createdByName', coalesce(nullif(trim(concat_ws(' ', page_rows.creator_first_name, page_rows.creator_last_name)), ''), page_rows.creator_email, 'Unknown administrator'),
      'createdByEmail', coalesce(page_rows.creator_email, 'unknown@invalid.local'),
      'createdAt', page_rows.created_at,
      'removedAt', page_rows.removed_at,
      'removedByName', CASE
        WHEN page_rows.remover_id IS NULL THEN NULL
        ELSE coalesce(nullif(trim(concat_ws(' ', page_rows.remover_first_name, page_rows.remover_last_name)), ''), page_rows.remover_email)
      END,
      'removalReason', page_rows.removal_reason
    ) ORDER BY page_rows.created_at DESC
  ), '[]'::jsonb)
    INTO v_items
    FROM (
      SELECT r.id, r.user_id, customer.customer_id,
             customer.first_name AS customer_first_name,
             customer.last_name AS customer_last_name,
             customer.email AS customer_email,
             r.wallet_id, wallet.currency::text AS wallet_currency,
             r.restriction_type::text, r.status, r.reason,
             r.effective_at, r.expires_at, r.internal_notes,
             r.created_at, r.removed_at, r.removal_reason,
             creator.first_name AS creator_first_name,
             creator.last_name AS creator_last_name,
             creator.email AS creator_email,
             remover.id AS remover_id,
             remover.first_name AS remover_first_name,
             remover.last_name AS remover_last_name,
             remover.email AS remover_email
        FROM public.bank_restrictions r
        LEFT JOIN public.bank_users customer ON customer.id = r.user_id
        LEFT JOIN public.bank_wallets wallet ON wallet.id = r.wallet_id
        LEFT JOIN public.bank_users creator ON creator.id = r.created_by_user_id
        LEFT JOIN public.bank_users remover ON remover.id = r.removed_by_user_id
       WHERE (v_type IS NULL OR r.restriction_type::text = v_type)
         AND (
           v_search IS NULL
           OR coalesce(r.reason, '') ILIKE '%' || v_search || '%'
           OR coalesce(r.internal_notes, '') ILIKE '%' || v_search || '%'
           OR r.wallet_id::text ILIKE '%' || v_search || '%'
           OR coalesce(customer.email, '') ILIKE '%' || v_search || '%'
           OR coalesce(customer.customer_id, '') ILIKE '%' || v_search || '%'
           OR coalesce(customer.first_name, '') ILIKE '%' || v_search || '%'
           OR coalesce(customer.last_name, '') ILIKE '%' || v_search || '%'
         )
         AND (
           v_status IS NULL
           OR (v_status = 'removed' AND r.status = 'removed')
           OR (v_status = 'scheduled' AND r.status = 'active' AND r.effective_at > now())
           OR (v_status = 'expired' AND r.status = 'active' AND r.expires_at <= now())
           OR (v_status = 'active' AND r.status = 'active'
               AND r.effective_at <= now()
               AND (r.expires_at IS NULL OR r.expires_at > now()))
         )
       ORDER BY r.created_at DESC
       LIMIT v_size OFFSET (v_page - 1) * v_size
    ) page_rows;

  RETURN jsonb_build_object(
    'items', v_items,
    'total', v_total,
    'page', v_page,
    'pageSize', v_size
  );
END;
$function$;

ALTER FUNCTION private.dutstar_admin_restrictions_read_v1(integer, integer, text, text, text)
  OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_restrictions_read_v1(integer, integer, text, text, text)
  FROM PUBLIC, anon, authenticated, dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_restrictions_read_v1(integer, integer, text, text, text)
  TO dutstar_admin_read;

COMMIT;
