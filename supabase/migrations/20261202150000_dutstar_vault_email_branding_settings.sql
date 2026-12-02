-- Advanced customer-controlled Vault receipt/email appearance settings.
BEGIN;
CREATE TABLE IF NOT EXISTS public.bank_vault_email_settings (
  user_id text PRIMARY KEY REFERENCES public.bank_users(id) ON DELETE CASCADE,
  sender_name text NOT NULL DEFAULT 'DUTSTAR' CHECK (length(sender_name) BETWEEN 1 AND 60),
  brand_color text NOT NULL DEFAULT '#6d28d9' CHECK (brand_color ~ '^#[0-9a-fA-F]{6}$'),
  receipt_footer text NOT NULL DEFAULT '' CHECK (length(receipt_footer) <= 300),
  include_reference boolean NOT NULL DEFAULT true,
  include_wallet_label boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.bank_vault_email_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dutstar_api_vault_email_settings_owner ON public.bank_vault_email_settings;
CREATE POLICY dutstar_api_vault_email_settings_owner ON public.bank_vault_email_settings
  FOR ALL TO dutstar_api USING (user_id=private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id=private.dutstar_current_clerk_user_id());
GRANT SELECT (user_id,sender_name,brand_color,receipt_footer,include_reference,include_wallet_label,updated_at),
  INSERT (user_id,sender_name,brand_color,receipt_footer,include_reference,include_wallet_label,updated_at),
  UPDATE (sender_name,brand_color,receipt_footer,include_reference,include_wallet_label,updated_at)
  ON public.bank_vault_email_settings TO dutstar_api;
COMMIT;
