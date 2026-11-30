-- Fixed-purpose, bounded admin audit log reader for the Cloudflare Worker.
-- The Worker verifies Clerk identity and the DUTSTAR admin allowlist before
-- invoking this function. The API role receives EXECUTE only; it cannot read
-- audit or customer tables directly.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_fn')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_read') THEN
    RAISE EXCEPTION 'DUTSTAR admin read roles must be provisioned first';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION private.dutstar_admin_audit_logs_v1(
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25,
  p_action text DEFAULT NULL,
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
  v_action text := nullif(left(trim(coalesce(p_action, '')), 80), '');
  v_search text := nullif(left(trim(coalesce(p_search, '')), 100), '');
  v_total integer;
  v_items jsonb;
BEGIN
  SELECT count(*)::integer
    INTO v_total
    FROM public.bank_audit_logs a
    LEFT JOIN public.bank_users actor ON actor.id = a.actor_user_id
    LEFT JOIN public.bank_users target ON target.id = a.target_user_id
   WHERE (v_action IS NULL OR a.action ILIKE '%' || v_action || '%')
     AND (
       v_search IS NULL
       OR a.action ILIKE '%' || v_search || '%'
       OR coalesce(a.reason, '') ILIKE '%' || v_search || '%'
       OR coalesce(actor.email, '') ILIKE '%' || v_search || '%'
       OR coalesce(actor.customer_id, '') ILIKE '%' || v_search || '%'
       OR coalesce(actor.first_name, '') ILIKE '%' || v_search || '%'
       OR coalesce(actor.last_name, '') ILIKE '%' || v_search || '%'
       OR coalesce(target.email, '') ILIKE '%' || v_search || '%'
       OR coalesce(target.customer_id, '') ILIKE '%' || v_search || '%'
       OR coalesce(target.first_name, '') ILIKE '%' || v_search || '%'
       OR coalesce(target.last_name, '') ILIKE '%' || v_search || '%'
     );

  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'id', page_rows.id,
      'actorName', coalesce(
        nullif(trim(concat_ws(' ', page_rows.actor_first_name, page_rows.actor_last_name)), ''),
        page_rows.actor_email,
        'Unknown administrator'
      ),
      'actorEmail', coalesce(page_rows.actor_email, 'unknown@invalid.local'),
      'targetName', coalesce(
        nullif(trim(concat_ws(' ', page_rows.target_first_name, page_rows.target_last_name)), ''),
        page_rows.target_email,
        'Unknown member'
      ),
      'targetEmail', coalesce(page_rows.target_email, 'unknown@invalid.local'),
      'action', page_rows.action,
      'reason', page_rows.reason,
      'createdAt', page_rows.created_at
    ) ORDER BY page_rows.created_at DESC
  ), '[]'::jsonb)
    INTO v_items
    FROM (
      SELECT a.id, a.action, a.reason, a.created_at,
             actor.first_name AS actor_first_name,
             actor.last_name AS actor_last_name,
             actor.email AS actor_email,
             target.first_name AS target_first_name,
             target.last_name AS target_last_name,
             target.email AS target_email
        FROM public.bank_audit_logs a
        LEFT JOIN public.bank_users actor ON actor.id = a.actor_user_id
        LEFT JOIN public.bank_users target ON target.id = a.target_user_id
       WHERE (v_action IS NULL OR a.action ILIKE '%' || v_action || '%')
         AND (
           v_search IS NULL
           OR a.action ILIKE '%' || v_search || '%'
           OR coalesce(a.reason, '') ILIKE '%' || v_search || '%'
           OR coalesce(actor.email, '') ILIKE '%' || v_search || '%'
           OR coalesce(actor.customer_id, '') ILIKE '%' || v_search || '%'
           OR coalesce(actor.first_name, '') ILIKE '%' || v_search || '%'
           OR coalesce(actor.last_name, '') ILIKE '%' || v_search || '%'
           OR coalesce(target.email, '') ILIKE '%' || v_search || '%'
           OR coalesce(target.customer_id, '') ILIKE '%' || v_search || '%'
           OR coalesce(target.first_name, '') ILIKE '%' || v_search || '%'
           OR coalesce(target.last_name, '') ILIKE '%' || v_search || '%'
         )
       ORDER BY a.created_at DESC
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

ALTER FUNCTION private.dutstar_admin_audit_logs_v1(integer, integer, text, text)
  OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_audit_logs_v1(integer, integer, text, text)
  FROM PUBLIC, anon, authenticated, dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_audit_logs_v1(integer, integer, text, text)
  TO dutstar_admin_read;

COMMIT;
