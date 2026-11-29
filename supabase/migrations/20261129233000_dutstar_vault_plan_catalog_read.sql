-- Customer API may read the public Vault plan catalog, but cannot modify plan pricing.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'bank_vault_paystack_plans'
       AND policyname = 'dutstar_api_vault_paystack_plans_read'
  ) THEN
    CREATE POLICY dutstar_api_vault_paystack_plans_read
      ON public.bank_vault_paystack_plans
      FOR SELECT
      TO dutstar_api
      USING (true);
  END IF;
END
$$;

GRANT SELECT ON TABLE public.bank_vault_paystack_plans TO dutstar_api;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.bank_vault_paystack_plans FROM dutstar_api;
