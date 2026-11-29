-- Private Vault transaction-note storage: customer-owned, encrypted payloads only.
-- The Worker encrypts notes with AES-256-GCM before they reach this table.
CREATE UNIQUE INDEX IF NOT EXISTS bank_vault_transaction_notes_user_transaction_uidx
  ON public.bank_vault_transaction_notes (user_id, transaction_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'bank_vault_transaction_notes'
       AND policyname = 'dutstar_api_vault_notes_owner_select'
  ) THEN
    CREATE POLICY dutstar_api_vault_notes_owner_select
      ON public.bank_vault_transaction_notes
      FOR SELECT TO dutstar_api
      USING (user_id = private.dutstar_current_clerk_user_id());
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'bank_vault_transaction_notes'
       AND policyname = 'dutstar_api_vault_notes_owner_insert'
  ) THEN
    CREATE POLICY dutstar_api_vault_notes_owner_insert
      ON public.bank_vault_transaction_notes
      FOR INSERT TO dutstar_api
      WITH CHECK (
        user_id = private.dutstar_current_clerk_user_id()
        AND EXISTS (
          SELECT 1 FROM public.bank_transactions t
           WHERE t.id = transaction_id
             AND (t.from_user_id = private.dutstar_current_clerk_user_id()
               OR t.to_user_id = private.dutstar_current_clerk_user_id()
               OR t.initiated_by_user_id = private.dutstar_current_clerk_user_id())
        )
      );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'bank_vault_transaction_notes'
       AND policyname = 'dutstar_api_vault_notes_owner_update'
  ) THEN
    CREATE POLICY dutstar_api_vault_notes_owner_update
      ON public.bank_vault_transaction_notes
      FOR UPDATE TO dutstar_api
      USING (user_id = private.dutstar_current_clerk_user_id())
      WITH CHECK (user_id = private.dutstar_current_clerk_user_id());
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'bank_vault_transaction_notes'
       AND policyname = 'dutstar_api_vault_notes_owner_delete'
  ) THEN
    CREATE POLICY dutstar_api_vault_notes_owner_delete
      ON public.bank_vault_transaction_notes
      FOR DELETE TO dutstar_api
      USING (user_id = private.dutstar_current_clerk_user_id());
  END IF;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.bank_vault_transaction_notes TO dutstar_api;
REVOKE TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.bank_vault_transaction_notes FROM dutstar_api;
