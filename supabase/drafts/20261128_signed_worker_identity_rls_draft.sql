-- DRAFT ONLY: do not apply until the Worker signing secret and this DB-side
-- secret are provisioned together, and the Worker transaction helper is updated.
-- The Worker must set app.dutstar_identity_token to:
--   base64url(UTF8(JSON.stringify({sub, iat, exp}))) + "." + hex(HMAC-SHA256(payload_b64, secret))
-- with exp <= iat + 120 seconds.
--
-- This function does not trust app.clerk_user_id. RLS calls the verifier directly,
-- so a caller may set the token GUC but cannot impersonate another subject without
-- the HMAC key. Replaying a token can only reuse the same short-lived subject.

BEGIN;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated, dutstar_api;

CREATE TABLE IF NOT EXISTS private.dutstar_db_identity_secret (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  secret bytea NOT NULL CHECK (octet_length(secret) >= 32),
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE private.dutstar_db_identity_secret FROM PUBLIC, anon, authenticated, dutstar_api;

CREATE OR REPLACE FUNCTION private.dutstar_current_clerk_user_id()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, extensions
AS $function$
DECLARE
  v_token text;
  v_payload_b64 text;
  v_signature_hex text;
  v_payload jsonb;
  v_secret bytea;
  v_subject text;
  v_issued_at numeric;
  v_expires_at numeric;
  v_now numeric := extract(epoch FROM statement_timestamp());
  v_expected_signature bytea;
BEGIN
  v_token := current_setting('app.dutstar_identity_token', true);
  IF v_token IS NULL OR length(v_token) > 4096 THEN
    RETURN NULL;
  END IF;

  v_payload_b64 := split_part(v_token, '.', 1);
  v_signature_hex := split_part(v_token, '.', 2);
  IF v_payload_b64 = '' OR v_signature_hex !~ '^[0-9a-f]{64}$'
     OR position('.' IN substring(v_token FROM length(v_payload_b64) + 2)) > 0 THEN
    RETURN NULL;
  END IF;

  SELECT secret INTO v_secret
    FROM private.dutstar_db_identity_secret
   WHERE singleton = true;
  IF v_secret IS NULL THEN
    RETURN NULL;
  END IF;

  v_expected_signature := extensions.hmac(convert_to(v_payload_b64, 'UTF8'), v_secret, 'sha256');
  IF v_expected_signature <> decode(v_signature_hex, 'hex') THEN
    RETURN NULL;
  END IF;

  v_payload := convert_from(
    decode(
      rpad(translate(v_payload_b64, '-_', '+/'), ((length(v_payload_b64) + 3) / 4)::integer * 4, '='),
      'base64'
    ),
    'UTF8'
  )::jsonb;

  v_subject := v_payload ->> 'sub';
  v_issued_at := (v_payload ->> 'iat')::numeric;
  v_expires_at := (v_payload ->> 'exp')::numeric;
  IF v_subject IS NULL OR length(v_subject) < 1 OR length(v_subject) > 256
     OR v_issued_at IS NULL OR v_expires_at IS NULL
     OR v_issued_at > v_now + 30
     OR v_expires_at <= v_now
     OR v_expires_at > v_issued_at + 120 THEN
    RETURN NULL;
  END IF;

  RETURN v_subject;
EXCEPTION WHEN OTHERS THEN
  -- Fail closed for malformed tokens, absent secrets, and verification errors.
  RETURN NULL;
END;
$function$;

ALTER FUNCTION private.dutstar_current_clerk_user_id() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dutstar_current_clerk_user_id() FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_current_clerk_user_id() TO dutstar_api;

-- Replace only the reviewed customer ownership policies. Existing grants remain
-- unchanged here; least-privilege grant reduction is a separate reviewed step.
DROP POLICY IF EXISTS dutstar_api_user_self_select ON public.bank_users;
CREATE POLICY dutstar_api_user_self_select ON public.bank_users
  FOR SELECT TO dutstar_api
  USING (id = private.dutstar_current_clerk_user_id());

DROP POLICY IF EXISTS dutstar_api_user_self_update_profile ON public.bank_users;
CREATE POLICY dutstar_api_user_self_update_profile ON public.bank_users
  FOR UPDATE TO dutstar_api
  USING (id = private.dutstar_current_clerk_user_id())
  WITH CHECK (id = private.dutstar_current_clerk_user_id());

DROP POLICY IF EXISTS dutstar_api_wallet_owner_insert ON public.bank_wallets;
CREATE POLICY dutstar_api_wallet_owner_insert ON public.bank_wallets
  FOR INSERT TO dutstar_api
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

DROP POLICY IF EXISTS dutstar_api_wallet_owner_select ON public.bank_wallets;
CREATE POLICY dutstar_api_wallet_owner_select ON public.bank_wallets
  FOR SELECT TO dutstar_api
  USING (user_id = private.dutstar_current_clerk_user_id());

DROP POLICY IF EXISTS dutstar_api_transaction_participant_select ON public.bank_transactions;
CREATE POLICY dutstar_api_transaction_participant_select ON public.bank_transactions
  FOR SELECT TO dutstar_api
  USING (
    from_user_id = private.dutstar_current_clerk_user_id()
    OR to_user_id = private.dutstar_current_clerk_user_id()
    OR initiated_by_user_id = private.dutstar_current_clerk_user_id()
  );

DROP POLICY IF EXISTS dutstar_vault_entitlements_owner_select ON public.bank_vault_admin_entitlements;
CREATE POLICY dutstar_vault_entitlements_owner_select ON public.bank_vault_admin_entitlements
  FOR SELECT TO dutstar_api
  USING (user_id = private.dutstar_current_clerk_user_id());

-- Saved payment methods: metadata read and soft-delete only; no INSERT and no
-- access to account_number_encrypted are granted by this draft.
GRANT SELECT (id, user_id, method, card_brand, bank_name, account_holder, country, last_four, deleted_at, created_at)
  ON public.bank_saved_payment_methods TO dutstar_api;
GRANT UPDATE (deleted_at) ON public.bank_saved_payment_methods TO dutstar_api;
DROP POLICY IF EXISTS dutstar_saved_payment_methods_owner_select ON public.bank_saved_payment_methods;
CREATE POLICY dutstar_saved_payment_methods_owner_select ON public.bank_saved_payment_methods
  FOR SELECT TO dutstar_api
  USING (user_id = private.dutstar_current_clerk_user_id() AND deleted_at IS NULL);
DROP POLICY IF EXISTS dutstar_saved_payment_methods_owner_soft_delete ON public.bank_saved_payment_methods;
CREATE POLICY dutstar_saved_payment_methods_owner_soft_delete ON public.bank_saved_payment_methods
  FOR UPDATE TO dutstar_api
  USING (user_id = private.dutstar_current_clerk_user_id() AND deleted_at IS NULL)
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

COMMIT;
