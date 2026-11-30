-- Fixed-purpose administrator restriction create/remove capability.
-- No direct table access is granted to dutstar_admin_write; it can only execute
-- this SECURITY DEFINER function. Financial history is not modified.
BEGIN;

-- The write role is non-login and has no table privileges. Provision it when
-- applying to a fresh development database; production already has this role.
DO $
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_write') THEN
    CREATE ROLE dutstar_admin_write NOLOGIN NOINHERIT;
  END IF;
END
$;
GRANT USAGE ON SCHEMA private TO dutstar_admin_write;

GRANT SELECT (id, customer_id, first_name, last_name, email)
  ON public.bank_users TO dutstar_admin_fn;
GRANT SELECT (id, user_id, currency, status, restriction_reason, restriction_notes,
              restricted_by_user_id, restricted_at)
  ON public.bank_wallets TO dutstar_admin_fn;
GRANT UPDATE (status, restriction_reason, restriction_notes, restricted_by_user_id,
              restricted_at, updated_at)
  ON public.bank_wallets TO dutstar_admin_fn;
GRANT SELECT (id, user_id, wallet_id, restriction_type, status, reason, effective_at,
              expires_at, internal_notes, created_by_user_id, removed_by_user_id,
              removed_at, removal_reason, created_at)
  ON public.bank_restrictions TO dutstar_admin_fn;
GRANT INSERT (user_id, wallet_id, restriction_type, reason, effective_at, expires_at,
              internal_notes, created_by_user_id)
  ON public.bank_restrictions TO dutstar_admin_fn;
GRANT UPDATE (status, removed_at, removed_by_user_id, removal_reason)
  ON public.bank_restrictions TO dutstar_admin_fn;
GRANT INSERT (actor_user_id, target_user_id, action, reason)
  ON public.bank_audit_logs TO dutstar_admin_fn;

CREATE POLICY dutstar_admin_fn_restriction_insert
  ON public.bank_restrictions FOR INSERT TO dutstar_admin_fn WITH CHECK (true);
CREATE POLICY dutstar_admin_fn_restriction_update
  ON public.bank_restrictions FOR UPDATE TO dutstar_admin_fn USING (true) WITH CHECK (true);
CREATE POLICY dutstar_admin_fn_wallet_update
  ON public.bank_wallets FOR UPDATE TO dutstar_admin_fn USING (true) WITH CHECK (true);
CREATE POLICY dutstar_admin_fn_restriction_audit_insert
  ON public.bank_audit_logs FOR INSERT TO dutstar_admin_fn WITH CHECK (true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_restriction_mutation_v1(
  p_action text,
  p_actor_user_id text,
  p_target_user_id text,
  p_restriction_id uuid,
  p_type text,
  p_wallet_id uuid,
  p_effective_at timestamptz,
  p_expires_at timestamptz,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_restriction record;
  v_customer record;
  v_wallet record;
  v_now timestamptz := now();
  v_result jsonb;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('create','remove')
     OR p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'invalid restriction mutation request' USING ERRCODE = '22023';
  END IF;

  IF p_action = 'create' THEN
    IF p_target_user_id IS NULL OR length(p_target_user_id) NOT BETWEEN 1 AND 128
       OR p_type IS NULL OR p_type NOT IN (
         'suspend_user','restrict_outgoing_transfers','restrict_withdrawals',
         'restrict_deposits','freeze_wallet','under_review','read_only'
       )
       OR p_effective_at IS NULL
       OR (p_expires_at IS NOT NULL AND p_expires_at <= p_effective_at)
       OR (p_type = 'freeze_wallet' AND p_wallet_id IS NULL) THEN
      RAISE EXCEPTION 'invalid restriction details' USING ERRCODE = '22023';
    END IF;

    SELECT id, customer_id, first_name, last_name, email INTO v_customer
      FROM public.bank_users
     WHERE id = p_target_user_id
     FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'customer not found' USING ERRCODE = 'P0002'; END IF;

    IF p_wallet_id IS NOT NULL THEN
      SELECT id, user_id, currency, status, restriction_reason, restriction_notes,
             restricted_by_user_id, restricted_at INTO v_wallet
        FROM public.bank_wallets
       WHERE id = p_wallet_id AND user_id = p_target_user_id
       FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'selected wallet does not belong to this customer' USING ERRCODE = '23503';
      END IF;
    END IF;

    INSERT INTO public.bank_restrictions (
      user_id, wallet_id, restriction_type, status, reason, effective_at,
      expires_at, internal_notes, created_by_user_id
    ) VALUES (
      p_target_user_id, p_wallet_id, p_type::public.bank_restriction_type, 'active',
      left(btrim(p_reason),500), p_effective_at, p_expires_at, NULL, p_actor_user_id
    ) RETURNING id, user_id, wallet_id, restriction_type, status, reason, effective_at,
                expires_at, internal_notes, created_by_user_id, removed_by_user_id,
                removed_at, removal_reason, created_at INTO v_restriction;

    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES (p_actor_user_id,p_target_user_id,'create_account_restriction',
      left(btrim(p_reason) || ' Restriction ' || v_restriction.id::text ||
        ' is ' || p_type || ', effective ' || p_effective_at::text ||
        CASE WHEN p_expires_at IS NULL THEN '' ELSE ' until ' || p_expires_at::text END || '.',500));

  ELSE
    IF p_restriction_id IS NULL THEN
      RAISE EXCEPTION 'restriction id is required' USING ERRCODE = '22023';
    END IF;

    -- Read the target id first, then lock customer before restriction to
    -- preserve the legacy transaction lock order and reduce deadlock risk.
    SELECT id, user_id INTO v_restriction
      FROM public.bank_restrictions
     WHERE id = p_restriction_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'restriction not found' USING ERRCODE = 'P0002'; END IF;

    SELECT id, customer_id, first_name, last_name, email INTO v_customer
      FROM public.bank_users
     WHERE id = v_restriction.user_id
     FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'customer not found' USING ERRCODE = 'P0002'; END IF;

    SELECT id, user_id, wallet_id, restriction_type, status, reason, effective_at,
           expires_at, internal_notes, created_by_user_id, removed_by_user_id,
           removed_at, removal_reason, created_at INTO v_restriction
      FROM public.bank_restrictions
     WHERE id = p_restriction_id
     FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'restriction not found' USING ERRCODE = 'P0002'; END IF;
    IF v_restriction.status = 'removed' THEN
      RAISE EXCEPTION 'restriction has already been removed' USING ERRCODE = '23505';
    END IF;

    UPDATE public.bank_restrictions
       SET status = 'removed',
           removed_at = v_now,
           removed_by_user_id = p_actor_user_id,
           removal_reason = left(btrim(p_reason),500)
     WHERE id = v_restriction.id
     RETURNING id, user_id, wallet_id, restriction_type, status, reason, effective_at,
               expires_at, internal_notes, created_by_user_id, removed_by_user_id,
               removed_at, removal_reason, created_at INTO v_restriction;

    IF v_restriction.wallet_id IS NOT NULL THEN
      SELECT id, user_id, currency, status, restriction_reason, restriction_notes,
             restricted_by_user_id, restricted_at INTO v_wallet
        FROM public.bank_wallets
       WHERE id = v_restriction.wallet_id
       FOR UPDATE;

      -- Only reverse the wallet freeze that this exact restriction created.
      -- Never clear a different administrator's or independent wallet hold.
      IF FOUND THEN
        IF v_wallet.status = 'restricted'
           AND v_wallet.restriction_reason = v_restriction.reason
           AND v_wallet.restricted_by_user_id = v_restriction.created_by_user_id THEN
          PERFORM 1
            FROM public.bank_restrictions remaining
           WHERE remaining.user_id = v_restriction.user_id
             AND remaining.wallet_id = v_restriction.wallet_id
             AND remaining.restriction_type = 'freeze_wallet'
             AND remaining.status = 'active'
             AND remaining.effective_at <= v_now
             AND (remaining.expires_at IS NULL OR remaining.expires_at > v_now)
           LIMIT 1;
          IF NOT FOUND THEN
            UPDATE public.bank_wallets
               SET status = 'active',
                   restriction_reason = NULL,
                   restriction_notes = NULL,
                   restricted_by_user_id = NULL,
                   restricted_at = NULL,
                   updated_at = v_now
             WHERE id = v_wallet.id
             RETURNING id, user_id, currency, status, restriction_reason, restriction_notes,
                       restricted_by_user_id, restricted_at INTO v_wallet;
          END IF;
        END IF;
      END IF;
    END IF;

    INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
    VALUES (p_actor_user_id,v_restriction.user_id,'remove_account_restriction',
      left(btrim(p_reason) || ' Restriction ' || v_restriction.id::text ||
        ' (' || v_restriction.restriction_type::text || ') removed.',500));
  END IF;

  SELECT jsonb_build_object(
    'id', r.id,
    'userId', r.user_id,
    'customerId', customer.customer_id,
    'userName', coalesce(nullif(trim(concat_ws(' ',customer.first_name,customer.last_name)),''),'DUTSTAR member'),
    'email', customer.email,
    'walletId', r.wallet_id,
    'walletCurrency', wallet.currency::text,
    'type', r.restriction_type::text,
    'status', CASE
      WHEN r.status = 'removed' THEN 'removed'
      WHEN r.effective_at > v_now THEN 'scheduled'
      WHEN r.expires_at IS NOT NULL AND r.expires_at <= v_now THEN 'expired'
      ELSE 'active'
    END,
    'reason', r.reason,
    'effectiveAt', r.effective_at,
    'expiresAt', r.expires_at,
    'internalNotes', r.internal_notes,
    'createdByName', coalesce(nullif(trim(concat_ws(' ',creator.first_name,creator.last_name)),''),creator.email,'Unknown administrator'),
    'createdByEmail', coalesce(creator.email,'unknown@invalid.local'),
    'createdAt', r.created_at,
    'removedAt', r.removed_at,
    'removedByName', CASE WHEN remover.id IS NULL THEN NULL
      ELSE coalesce(nullif(trim(concat_ws(' ',remover.first_name,remover.last_name)),''),remover.email) END,
    'removalReason', r.removal_reason
  ) INTO v_result
  FROM public.bank_restrictions r
  JOIN public.bank_users customer ON customer.id = r.user_id
  LEFT JOIN public.bank_wallets wallet ON wallet.id = r.wallet_id
  LEFT JOIN public.bank_users creator ON creator.id = r.created_by_user_id
  LEFT JOIN public.bank_users remover ON remover.id = r.removed_by_user_id
  WHERE r.id = v_restriction.id;

  RETURN v_result;
END;
$function$;

ALTER FUNCTION private.dutstar_admin_restriction_mutation_v1(
  text,text,text,uuid,text,uuid,timestamptz,timestamptz,text
) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_restriction_mutation_v1(
  text,text,text,uuid,text,uuid,timestamptz,timestamptz,text
) FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_restriction_mutation_v1(
  text,text,text,uuid,text,uuid,timestamptz,timestamptz,text
) TO dutstar_admin_write;

COMMIT;
