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



-- Remaining customer-owned Worker policies are migrated in the same cutover.
-- Preserve their existing operation scopes and category restrictions.
ALTER POLICY dutstar_api_ledger_wallet_owner_select
  ON public.bank_ledger_entries
  USING (EXISTS (
    SELECT 1 FROM public.bank_wallets w
     WHERE w.id = bank_ledger_entries.wallet_id
       AND w.user_id = private.dutstar_current_clerk_user_id()
  ));

ALTER POLICY dutstar_api_notification_owner_delete
  ON public.bank_notifications
  USING (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_notification_owner_select
  ON public.bank_notifications
  USING (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_api_notification_owner_update
  ON public.bank_notifications
  USING (user_id = private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_api_restriction_owner_select
  ON public.bank_restrictions
  USING (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_api_sandbox_request_owner_select
  ON public.bank_sandbox_requests
  USING (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_api_support_conversation_owner_insert
  ON public.bank_support_conversations
  WITH CHECK (
    user_id = private.dutstar_current_clerk_user_id()
    AND category = 'general'
  );
ALTER POLICY dutstar_api_support_conversation_owner_select
  ON public.bank_support_conversations
  USING (
    user_id = private.dutstar_current_clerk_user_id()
    AND category = 'general'
  );
ALTER POLICY dutstar_api_support_conversation_owner_update
  ON public.bank_support_conversations
  USING (
    user_id = private.dutstar_current_clerk_user_id()
    AND category = 'general'
  )
  WITH CHECK (
    user_id = private.dutstar_current_clerk_user_id()
    AND category = 'general'
  );

ALTER POLICY dutstar_api_support_message_owner_insert
  ON public.bank_support_messages
  WITH CHECK (
    sender_user_id = private.dutstar_current_clerk_user_id()
    AND sender_role = 'customer'
    AND EXISTS (
      SELECT 1 FROM public.bank_support_conversations c
       WHERE c.id = bank_support_messages.conversation_id
         AND c.user_id = private.dutstar_current_clerk_user_id()
         AND c.category = 'general'
    )
  );
ALTER POLICY dutstar_api_support_message_owner_select
  ON public.bank_support_messages
  USING (EXISTS (
    SELECT 1 FROM public.bank_support_conversations c
     WHERE c.id = bank_support_messages.conversation_id
       AND c.user_id = private.dutstar_current_clerk_user_id()
       AND c.category = 'general'
  ));

ALTER POLICY dutstar_vault_passcode_reset_owner
  ON public.bank_vault_passcode_reset_tokens
  USING (user_id = private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY bank_vault_paystack_events_owner
  ON public.bank_vault_paystack_events
  USING (user_id = private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());

ALTER POLICY dutstar_vault_sessions_owner_delete
  ON public.bank_vault_sessions
  USING (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_vault_sessions_owner_insert
  ON public.bank_vault_sessions
  WITH CHECK (user_id = private.dutstar_current_clerk_user_id());
ALTER POLICY dutstar_vault_sessions_owner_select
  ON public.bank_vault_sessions
  USING (user_id = private.dutstar_current_clerk_user_id());

COMMIT;
