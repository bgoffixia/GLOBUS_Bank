-- Read-only DUTSTAR admin settings projection.
-- Sensitive manual Vault payment instructions/account details are deliberately
-- excluded. The API role receives EXECUTE only, not table access.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_fn')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_read') THEN
    RAISE EXCEPTION 'DUTSTAR admin read roles must be provisioned first';
  END IF;
END
$$;

GRANT SELECT (
  id,
  customer_email_sender_domain,
  customer_email_sender_display_name,
  funding_limit,
  second_approval_threshold,
  frozen_incoming_policy,
  vault_plan_1m_price_minor,
  vault_plan_3m_price_minor,
  vault_plan_1y_price_minor,
  updated_at,
  default_support_url,
  support_email,
  transfer_alert_email_from
) ON public.bank_admin_settings TO dutstar_admin_fn;

ALTER TABLE public.bank_admin_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dutstar_admin_fn_settings_read ON public.bank_admin_settings;
CREATE POLICY dutstar_admin_fn_settings_read ON public.bank_admin_settings
  FOR SELECT TO dutstar_admin_fn USING (true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_settings_read_v1()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT jsonb_build_object(
    'customerEmailSenderDomain', s.customer_email_sender_domain,
    'customerEmailSenderDisplayName', s.customer_email_sender_display_name,
    'transferAlertEmailFrom', s.transfer_alert_email_from,
    'defaultSupportUrl', s.default_support_url,
    'supportEmail', s.support_email,
    'fundingLimit', s.funding_limit,
    'secondApprovalThreshold', s.second_approval_threshold,
    'frozenIncomingPolicy', 'allow_frozen',
    'vaultPlan1mPrice', to_char(s.vault_plan_1m_price_minor::numeric / 100, 'FM999999999999990.00'),
    'vaultPlan3mPrice', to_char(s.vault_plan_3m_price_minor::numeric / 100, 'FM999999999999990.00'),
    'vaultPlan1yPrice', to_char(s.vault_plan_1y_price_minor::numeric / 100, 'FM999999999999990.00'),
    'updatedAt', s.updated_at
  )
  FROM public.bank_admin_settings s
  WHERE s.id = 'operations'
  LIMIT 1;
$function$;

ALTER FUNCTION private.dutstar_admin_settings_read_v1() OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_settings_read_v1()
  FROM PUBLIC, anon, authenticated, dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_settings_read_v1()
  TO dutstar_admin_read;

COMMIT;
