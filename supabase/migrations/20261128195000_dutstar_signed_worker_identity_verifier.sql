-- Installs the signed Worker identity verifier only.
-- The matching secret must be provisioned separately in Supabase Vault as
-- "dutstar_db_identity_hmac_secret" and Cloudflare Worker secret binding
-- "DB_IDENTITY_HMAC_SECRET" before the application starts signing tokens.
-- This migration intentionally does NOT change any existing RLS policies.

BEGIN;
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated, dutstar_api;

CREATE OR REPLACE FUNCTION private.dutstar_current_clerk_user_id()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, extensions, vault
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
  IF v_token IS NULL OR length(v_token) > 4096 THEN RETURN NULL; END IF;

  v_payload_b64 := split_part(v_token, '.', 1);
  v_signature_hex := split_part(v_token, '.', 2);
  IF v_payload_b64 = '' OR v_signature_hex !~ '^[0-9a-f]{64}$'
     OR position('.' IN substring(v_token FROM length(v_payload_b64) + 2)) > 0 THEN
    RETURN NULL;
  END IF;

  SELECT convert_to(decrypted_secret, 'UTF8')
    INTO v_secret
    FROM vault.decrypted_secrets
   WHERE name = 'dutstar_db_identity_hmac_secret'
   LIMIT 1;
  IF v_secret IS NULL OR octet_length(v_secret) < 32 THEN RETURN NULL; END IF;

  v_expected_signature := extensions.hmac(convert_to(v_payload_b64, 'UTF8'), v_secret, 'sha256');
  IF v_expected_signature <> decode(v_signature_hex, 'hex') THEN RETURN NULL; END IF;

  v_payload := convert_from(
    decode(rpad(translate(v_payload_b64, '-_', '+/'),
      ((length(v_payload_b64) + 3) / 4)::integer * 4, '='), 'base64'),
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
  RETURN NULL;
END;
$function$;

ALTER FUNCTION private.dutstar_current_clerk_user_id() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dutstar_current_clerk_user_id() FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_current_clerk_user_id() TO dutstar_api;
COMMIT;
