-- Replace the six customer ownership policies that previously trusted the
-- caller-settable app.clerk_user_id transaction setting.
-- The signed verifier is installed by 20261128195113_dutstar_signed_worker_identity_verifier.sql.
BEGIN;

ALTER POLICY dutstar_api_transaction_participant_select
  ON public.bank_transactions
  USING (
    from_user_id = private.dutstar_current_clerk_user_id()
    OR to_user_id = private.dutstar_current_clerk_user_id()
    OR initiated_by_user_id = private.dutstar_current_clerk_user_id()
  );

ALTER POLICY dutstar_api_user_self_select
  ON public.bank_users
  USING (id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_api_user_self_update_profile
  ON public.bank_users
  USING (id = private.dutstar_current_clerk_user_id())
  WITH CHECK (id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_vault_entitlements_owner_select
  ON public.bank_vault_admin_entitlements
  USING (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_api_wallet_owner_insert
  ON public.bank_wallets
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_api_wallet_owner_select
  ON public.bank_wallets
  USING (user_id = private.dutstar_current_clerk_user_id());

COMMIT;
