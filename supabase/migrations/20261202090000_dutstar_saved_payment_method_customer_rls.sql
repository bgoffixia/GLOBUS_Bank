-- Enable customer-owned saved payment methods for the Cloudflare Worker.
-- The Worker verifies Clerk and installs a short-lived signed identity token
-- before any statement runs under dutstar_api. RLS binds every row to that
-- verified Clerk subject; the browser cannot choose user_id independently.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.bank_saved_payment_methods') IS NULL THEN
    RAISE EXCEPTION 'public.bank_saved_payment_methods must exist before this migration';
  END IF;
  IF to_regprocedure('private.dutstar_current_clerk_user_id()') IS NULL THEN
    RAISE EXCEPTION 'private.dutstar_current_clerk_user_id() must exist before this migration';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_api') THEN
    RAISE EXCEPTION 'dutstar_api role must exist before this migration';
  END IF;
END
$$;

ALTER TABLE public.bank_saved_payment_methods ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dutstar_api_saved_payment_method_owner_select
  ON public.bank_saved_payment_methods;
CREATE POLICY dutstar_api_saved_payment_method_owner_select
  ON public.bank_saved_payment_methods
  FOR SELECT TO dutstar_api
  USING (user_id = private.dutstar_current_clerk_user_id());

DROP POLICY IF EXISTS dutstar_api_saved_payment_method_owner_insert
  ON public.bank_saved_payment_methods;
CREATE POLICY dutstar_api_saved_payment_method_owner_insert
  ON public.bank_saved_payment_methods
  FOR INSERT TO dutstar_api
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

DROP POLICY IF EXISTS dutstar_api_saved_payment_method_owner_update
  ON public.bank_saved_payment_methods;
CREATE POLICY dutstar_api_saved_payment_method_owner_update
  ON public.bank_saved_payment_methods
  FOR UPDATE TO dutstar_api
  USING (user_id = private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

GRANT SELECT, INSERT, UPDATE ON public.bank_saved_payment_methods TO dutstar_api;

-- The audit table already has an owner-bound INSERT policy in production.
-- Grant only INSERT; the API role cannot read or modify audit history.
GRANT INSERT ON public.bank_audit_logs TO dutstar_api;

COMMIT;
