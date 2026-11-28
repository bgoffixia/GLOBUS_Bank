-- Customer finance ownership must use the signed Worker identity envelope.
-- The legacy app.clerk_user_id GUC is retained only for compatibility and is not
-- an authorization source after this migration.
BEGIN;

ALTER POLICY dutstar_api_loan_application_owner_insert
  ON public.bank_finance_loan_applications
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_loan_application_owner_select
  ON public.bank_finance_loan_applications
  USING (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_loan_application_owner_update
  ON public.bank_finance_loan_applications
  USING (user_id = private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_api_financial_account_owner_insert
  ON public.bank_financial_accounts
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_financial_account_owner_select
  ON public.bank_financial_accounts
  USING (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_financial_account_owner_update
  ON public.bank_financial_accounts
  USING (user_id = private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_api_personal_finance_owner_delete
  ON public.bank_personal_finance_records
  USING (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_personal_finance_owner_insert
  ON public.bank_personal_finance_records
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_personal_finance_owner_select
  ON public.bank_personal_finance_records
  USING (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_personal_finance_owner_update
  ON public.bank_personal_finance_records
  USING (user_id = private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

COMMIT;
