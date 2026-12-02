-- Narrow customer-owned update permissions for Vault email/receipt and push preferences.
BEGIN;

GRANT UPDATE (
  vault_email_alerts_enabled,
  preferred_receipt_template,
  push_transfer_alerts_enabled,
  push_wallet_alerts_enabled,
  push_security_alerts_enabled,
  updated_at
) ON TABLE public.bank_users TO dutstar_api;

COMMIT;
