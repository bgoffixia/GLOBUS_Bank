-- Align the database catalog with all receipt layouts accepted by the API.
-- The grant is column-scoped; customer ownership remains enforced by the
-- signed-identity bank_users UPDATE policy.
ALTER TABLE public.bank_users
  DROP CONSTRAINT IF EXISTS bank_users_preferred_receipt_template_check;

ALTER TABLE public.bank_users
  ADD CONSTRAINT bank_users_preferred_receipt_template_check
  CHECK (preferred_receipt_template IN (
    'standard',
    'bank_payment',
    'transfer_journey',
    'transfer_ledger',
    'settlement_statement',
    'editorial_ledger',
    'transfer_ledger_columnar',
    'settlement_ledger',
    'reconciliation_statement',
    'settlement_timeline',
    'archival_statement'
  ));

GRANT UPDATE (preferred_receipt_template, updated_at)
  ON public.bank_users TO dutstar_api;
