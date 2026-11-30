BEGIN;

GRANT UPDATE (
  transfers_enabled,
  deposits_enabled,
  withdrawals_enabled,
  future_transfer_mode,
  updated_at
) ON TABLE public.bank_wallets TO dutstar_api;

DROP POLICY IF EXISTS dutstar_api_wallet_owner_update ON public.bank_wallets;
CREATE POLICY dutstar_api_wallet_owner_update
  ON public.bank_wallets
  FOR UPDATE
  TO dutstar_api
  USING (
    user_id = private.dutstar_current_clerk_user_id()
    AND status = 'active'
    AND restriction_reason IS NULL
    AND restricted_at IS NULL
    AND restricted_by_user_id IS NULL
  )
  WITH CHECK (
    user_id = private.dutstar_current_clerk_user_id()
    AND status = 'active'
    AND restriction_reason IS NULL
    AND restricted_at IS NULL
    AND restricted_by_user_id IS NULL
  );

COMMIT;
