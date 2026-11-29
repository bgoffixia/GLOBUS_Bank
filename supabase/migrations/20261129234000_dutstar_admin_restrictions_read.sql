-- Read-only, bounded admin restriction register.
-- Writes remain disabled in the Worker until separately reviewed step-up and audit controls exist.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_fn')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_read') THEN
    RAISE EXCEPTION 'DUTSTAR admin read roles must be provisioned before restrictions read';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION private.dutstar_admin_restrictions_read_v1(
  p_search text DEFAULT NULL,
  p_type text DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_page integer := greatest(coalesce(p_page,1),1);
  v_size integer := least(greatest(coalesce(p_page_size,25),1),100);
  v_search text := nullif(left(trim(coalesce(p_search,'')),100),'');
  v_total integer;
  v_items jsonb;
BEGIN
  WITH filtered AS (
    SELECT
      r.id, r.user_id, r.wallet_id, r.restriction_type::text AS restriction_type,
      CASE
        WHEN r.status::text = 'removed' THEN 'removed'
        WHEN r.expires_at IS NOT NULL AND r.expires_at <= now() THEN 'expired'
        WHEN r.effective_at > now() THEN 'scheduled'
        ELSE 'active'
      END AS effective_status,
      r.reason, r.effective_at, r.expires_at, r.internal_notes,
      r.created_by_user_id, r.removed_by_user_id, r.removed_at, r.removal_reason, r.created_at,
      u.customer_id, u.email, concat_ws(' ',u.first_name,u.last_name) AS user_name,
      w.currency::text AS wallet_currency,
      concat_ws(' ',creator.first_name,creator.last_name) AS created_by_name,
      creator.email AS created_by_email,
      concat_ws(' ',remover.first_name,remover.last_name) AS removed_by_name
    FROM public.bank_restrictions r
    JOIN public.bank_users u ON u.id = r.user_id
    LEFT JOIN public.bank_wallets w ON w.id = r.wallet_id AND w.user_id = r.user_id
    LEFT JOIN public.bank_users creator ON creator.id = r.created_by_user_id
    LEFT JOIN public.bank_users remover ON remover.id = r.removed_by_user_id
    WHERE (p_type IS NULL OR p_type = '' OR r.restriction_type::text = p_type)
      AND (p_status IS NULL OR p_status = '' OR
        CASE
          WHEN r.status::text = 'removed' THEN 'removed'
          WHEN r.expires_at IS NOT NULL AND r.expires_at <= now() THEN 'expired'
          WHEN r.effective_at > now() THEN 'scheduled'
          ELSE 'active'
        END = p_status)
      AND (v_search IS NULL OR
        coalesce(u.email,'') ILIKE '%'||v_search||'%' OR
        coalesce(u.customer_id,'') ILIKE '%'||v_search||'%' OR
        concat_ws(' ',u.first_name,u.last_name) ILIKE '%'||v_search||'%' OR
        r.reason ILIKE '%'||v_search||'%' OR
        coalesce(r.internal_notes,'') ILIKE '%'||v_search||'%' OR
        coalesce(w.currency::text,'') ILIKE '%'||v_search||'%' OR
        r.wallet_id::text ILIKE '%'||v_search||'%')
  )
  SELECT
    (SELECT count(*)::integer FROM filtered),
    coalesce(jsonb_agg(jsonb_build_object(
      'id',x.id,
      'userId',x.user_id,
      'customerId',x.customer_id,
      'userName',coalesce(nullif(trim(x.user_name),''),'DUTSTAR member'),
      'email',x.email,
      'walletId',x.wallet_id,
      'walletCurrency',x.wallet_currency,
      'type',x.restriction_type,
      'status',x.effective_status,
      'reason',x.reason,
      'effectiveAt',x.effective_at,
      'expiresAt',x.expires_at,
      'internalNotes',x.internal_notes,
      'createdByName',coalesce(nullif(trim(x.created_by_name),''),'DUTSTAR administrator'),
      'createdByEmail',coalesce(x.created_by_email,''),
      'createdAt',x.created_at,
      'removedAt',x.removed_at,
      'removedByName',nullif(trim(x.removed_by_name),''),
      'removalReason',x.removal_reason
    ) ORDER BY x.created_at DESC) FILTER (WHERE x.id IS NOT NULL),'[]'::jsonb)
  INTO v_total,v_items
  FROM (SELECT * FROM filtered ORDER BY created_at DESC LIMIT v_size OFFSET (v_page-1)*v_size) x;

  RETURN jsonb_build_object('items',v_items,'total',v_total,'page',v_page,'pageSize',v_size);
END;
$function$;

ALTER FUNCTION private.dutstar_admin_restrictions_read_v1(text,text,text,integer,integer) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_restrictions_read_v1(text,text,text,integer,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_restrictions_read_v1(text,text,text,integer,integer) TO dutstar_admin_read;
