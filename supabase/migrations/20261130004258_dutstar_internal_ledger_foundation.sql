-- DUTSTAR internal-ledger foundation.
-- This migration deliberately creates no financial postings and grants no admin write access.
BEGIN;

CREATE TABLE IF NOT EXISTS private.dutstar_ledger_accounts (
  account_code text PRIMARY KEY,
  account_name text NOT NULL,
  account_class text NOT NULL CHECK (account_class IN ('asset','liability','equity','income','expense')),
  normal_side text NOT NULL CHECK (normal_side IN ('debit','credit')),
  is_control_account boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (account_code ~ '^[A-Z][A-Z0-9_]{2,63}$')
);

INSERT INTO private.dutstar_ledger_accounts
  (account_code, account_name, account_class, normal_side, is_control_account)
VALUES
  ('ASSET_CASH_CLEARING', 'Cash clearing control', 'asset', 'debit', true),
  ('ASSET_SETTLEMENT_CLEARING', 'Internal settlement clearing', 'asset', 'debit', true),
  ('LIABILITY_CUSTOMER_WALLET', 'Customer wallet balances', 'liability', 'credit', true),
  ('LIABILITY_WITHDRAWAL_PAYABLE', 'Internal withdrawal payable', 'liability', 'credit', true),
  ('LIABILITY_TRANSFER_CLEARING', 'Internal transfer clearing', 'liability', 'credit', true),
  ('EQUITY_OPENING_BALANCE', 'Verified opening balance equity', 'equity', 'credit', true),
  ('EQUITY_ADMIN_ADJUSTMENT', 'Authorized admin adjustment offset', 'equity', 'credit', true),
  ('INCOME_FEES', 'Recognized fees', 'income', 'credit', false),
  ('EXPENSE_ADJUSTMENTS', 'Approved adjustment expense', 'expense', 'debit', false)
ON CONFLICT (account_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS private.dutstar_ledger_posting_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL UNIQUE REFERENCES public.bank_transactions(id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL UNIQUE,
  posting_type text NOT NULL CHECK (posting_type IN
    ('internal_transfer','internal_withdrawal','admin_adjustment','opening_balance','correction','reversal')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','reversed')),
  actor_user_id text NOT NULL,
  actor_email text NOT NULL,
  actor_role text NOT NULL,
  target_user_id text,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 8 AND 1000),
  correlation_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  posted_at timestamptz,
  CHECK ((status = 'draft' AND posted_at IS NULL) OR (status IN ('posted','reversed') AND posted_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS dutstar_ledger_posting_batches_status_created_idx
  ON private.dutstar_ledger_posting_batches(status, created_at DESC);
CREATE INDEX IF NOT EXISTS dutstar_ledger_posting_batches_target_created_idx
  ON private.dutstar_ledger_posting_batches(target_user_id, created_at DESC);

ALTER TABLE public.bank_ledger_entries
  ADD COLUMN IF NOT EXISTS posting_batch_id uuid
  REFERENCES private.dutstar_ledger_posting_batches(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS bank_ledger_entries_posting_batch_idx
  ON public.bank_ledger_entries(posting_batch_id)
  WHERE posting_batch_id IS NOT NULL;

ALTER TABLE public.bank_ledger_entries
  ADD CONSTRAINT bank_ledger_entries_amount_positive_check
  CHECK (amount_minor > 0) NOT VALID;
ALTER TABLE public.bank_ledger_entries
  VALIDATE CONSTRAINT bank_ledger_entries_amount_positive_check;

ALTER TABLE public.bank_ledger_entries
  ADD CONSTRAINT bank_ledger_entries_side_check
  CHECK (side IN ('debit','credit')) NOT VALID;
ALTER TABLE public.bank_ledger_entries
  VALIDATE CONSTRAINT bank_ledger_entries_side_check;

CREATE TABLE IF NOT EXISTS private.dutstar_admin_financial_action_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id text NOT NULL,
  actor_email text NOT NULL,
  actor_role text NOT NULL,
  action text NOT NULL CHECK (action IN
    ('withdrawal_processed','transfer_executed','account_adjusted','ledger_reversed','opening_balance_imported')),
  target_user_id text,
  target_wallet_id uuid REFERENCES public.bank_wallets(id) ON DELETE RESTRICT,
  transaction_id uuid REFERENCES public.bank_transactions(id) ON DELETE RESTRICT,
  posting_batch_id uuid REFERENCES private.dutstar_ledger_posting_batches(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 8 AND 1000),
  before_state jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(before_state) = 'object'),
  after_state jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(after_state) = 'object'),
  correlation_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS dutstar_admin_financial_audit_created_idx
  ON private.dutstar_admin_financial_action_audit(created_at DESC);
CREATE INDEX IF NOT EXISTS dutstar_admin_financial_audit_target_idx
  ON private.dutstar_admin_financial_action_audit(target_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS private.dutstar_ledger_reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id uuid NOT NULL REFERENCES public.bank_wallets(id) ON DELETE RESTRICT,
  currency public.bank_currency_code NOT NULL,
  source_balance_minor bigint NOT NULL,
  ledger_balance_minor bigint NOT NULL,
  variance_minor bigint GENERATED ALWAYS AS (source_balance_minor - ledger_balance_minor) STORED,
  source_as_of timestamptz NOT NULL,
  evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 3 AND 500),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','matched','variance','approved_for_opening')),
  prepared_by text NOT NULL,
  reviewed_by text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  CHECK ((status = 'pending' AND reviewed_at IS NULL) OR (status <> 'pending' AND reviewed_at IS NOT NULL)),
  CHECK (reviewed_by IS NULL OR reviewed_by <> prepared_by)
);

CREATE INDEX IF NOT EXISTS dutstar_ledger_reconciliation_wallet_idx
  ON private.dutstar_ledger_reconciliation_runs(wallet_id, created_at DESC);
CREATE INDEX IF NOT EXISTS dutstar_ledger_reconciliation_status_idx
  ON private.dutstar_ledger_reconciliation_runs(status, created_at DESC);

CREATE OR REPLACE FUNCTION private.dutstar_reject_ledger_entry_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'Ledger entries are immutable; post a compensating entry instead'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS dutstar_ledger_entries_immutable ON public.bank_ledger_entries;
CREATE TRIGGER dutstar_ledger_entries_immutable
BEFORE UPDATE OR DELETE ON public.bank_ledger_entries
FOR EACH ROW EXECUTE FUNCTION private.dutstar_reject_ledger_entry_mutation();

CREATE OR REPLACE FUNCTION private.dutstar_reject_financial_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'Financial audit records are append-only'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS dutstar_admin_financial_audit_immutable
  ON private.dutstar_admin_financial_action_audit;
CREATE TRIGGER dutstar_admin_financial_audit_immutable
BEFORE UPDATE OR DELETE ON private.dutstar_admin_financial_action_audit
FOR EACH ROW EXECUTE FUNCTION private.dutstar_reject_financial_audit_mutation();

ALTER TABLE private.dutstar_ledger_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dutstar_ledger_posting_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dutstar_admin_financial_action_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dutstar_ledger_reconciliation_runs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE private.dutstar_ledger_accounts FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read, dutstar_admin_fn;
REVOKE ALL ON TABLE private.dutstar_ledger_posting_batches FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read, dutstar_admin_fn;
REVOKE ALL ON TABLE private.dutstar_admin_financial_action_audit FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read, dutstar_admin_fn;
REVOKE ALL ON TABLE private.dutstar_ledger_reconciliation_runs FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read, dutstar_admin_fn;

REVOKE ALL ON FUNCTION private.dutstar_reject_ledger_entry_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.dutstar_reject_financial_audit_mutation() FROM PUBLIC, anon, authenticated;

COMMIT;
