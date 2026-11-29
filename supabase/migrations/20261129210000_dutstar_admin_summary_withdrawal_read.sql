-- Read-only DUTSTAR admin summary and withdrawal queue capability.
-- Clerk primary-email allowlisting is enforced by the Worker before it can SET ROLE.
-- The API role receives EXECUTE on one fixed-purpose function only; it has no table reads.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_fn') THEN
    CREATE ROLE dutstar_admin_fn NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dutstar_admin_read') THEN
    CREATE ROLE dutstar_admin_read NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

ALTER ROLE dutstar_admin_fn NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
ALTER ROLE dutstar_admin_read NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;

-- The Hyperdrive connection role may assume only the restricted EXECUTE-only role
-- after the Worker has completed Clerk verification and email allowlist checks.
GRANT dutstar_admin_read TO postgres;
GRANT USAGE ON SCHEMA private TO dutstar_admin_read;
GRANT USAGE ON SCHEMA public TO dutstar_admin_fn;

-- Function-owner column privileges: no credential, payment-token, or raw audit data.
GRANT SELECT (id, first_name, last_name, email, account_status)
  ON TABLE public.bank_users TO dutstar_admin_fn;
GRANT SELECT (user_id, restriction_type, status, effective_at, expires_at)
  ON TABLE public.bank_restrictions TO dutstar_admin_fn;
GRANT SELECT (id, status, type)
  ON TABLE public.bank_transactions TO dutstar_admin_fn;
GRANT SELECT (currency, side, amount_minor)
  ON TABLE public.bank_ledger_entries TO dutstar_admin_fn;
GRANT SELECT (id, transaction_id, reference, user_id, type, currency,
              amount_minor, status, created_at, payment_method, payment_method_summary)
  ON TABLE public.bank_sandbox_requests TO dutstar_admin_fn;

ALTER TABLE public.bank_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_restrictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_sandbox_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dutstar_admin_fn_summary_read ON public.bank_users;
CREATE POLICY dutstar_admin_fn_summary_read ON public.bank_users
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_restrictions_read ON public.bank_restrictions;
CREATE POLICY dutstar_admin_fn_restrictions_read ON public.bank_restrictions
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_transactions_read ON public.bank_transactions;
CREATE POLICY dutstar_admin_fn_transactions_read ON public.bank_transactions
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_ledger_read ON public.bank_ledger_entries;
CREATE POLICY dutstar_admin_fn_ledger_read ON public.bank_ledger_entries
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_withdrawal_queue_read ON public.bank_sandbox_requests;
CREATE POLICY dutstar_admin_fn_withdrawal_queue_read ON public.bank_sandbox_requests
  FOR SELECT TO dutstar_admin_fn USING (true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_overview_v1(p_user_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH user_counts AS (
    SELECT
      count(*)::integer AS registered_users,
      count(*) FILTER (
        WHERE u.account_status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM public.bank_restrictions r
             WHERE r.user_id = u.id
               AND r.status = 'active'
               AND r.effective_at <= now()
               AND (r.expires_at IS NULL OR r.expires_at > now())
          )
      )::integer AS active_accounts,
      count(*) FILTER (
        WHERE (
          u.account_status = 'restricted'
          OR EXISTS (
            SELECT 1 FROM public.bank_restrictions r
             WHERE r.user_id = u.id
               AND r.status = 'active'
               AND r.effective_at <= now()
               AND (r.expires_at IS NULL OR r.expires_at > now())
          )
        )
        AND NOT (
          u.account_status = 'suspended'
          OR EXISTS (
            SELECT 1 FROM public.bank_restrictions r
             WHERE r.user_id = u.id
               AND r.restriction_type = 'suspend_user'
               AND r.status = 'active'
               AND r.effective_at <= now()
               AND (r.expires_at IS NULL OR r.expires_at > now())
          )
        )
      )::integer AS restricted_accounts,
      count(*) FILTER (
        WHERE u.account_status = 'suspended'
          OR EXISTS (
            SELECT 1 FROM public.bank_restrictions r
             WHERE r.user_id = u.id
               AND r.restriction_type = 'suspend_user'
               AND r.status = 'active'
               AND r.effective_at <= now()
               AND (r.expires_at IS NULL OR r.expires_at > now())
          )
      )::integer AS suspended_accounts
    FROM public.bank_users u
  ),
  transaction_counts AS (
    SELECT
      count(*) FILTER (WHERE t.status = 'pending' AND t.type <> 'deposit_request')::integer AS pending_operations,
      count(*)::integer AS ledger_transactions
    FROM public.bank_transactions t
  ),
  ledger_totals AS (
    SELECT
      coalesce(jsonb_agg(jsonb_build_object(
        'currency', x.currency,
        'amount', to_char(x.total_minor / 100.0, 'FM999999999999990.00')
      ) ORDER BY x.currency) FILTER (WHERE x.side = 'credit'), '[]'::jsonb) AS credits,
      coalesce(jsonb_agg(jsonb_build_object(
        'currency', x.currency,
        'amount', to_char(x.total_minor / 100.0, 'FM999999999999990.00')
      ) ORDER BY x.currency) FILTER (WHERE x.side = 'debit'), '[]'::jsonb) AS debits
    FROM (
      SELECT currency::text AS currency, side, sum(amount_minor)::numeric AS total_minor
        FROM public.bank_ledger_entries
       GROUP BY currency::text, side
    ) x
  ),
  withdrawal_queue AS (
    SELECT coalesce(jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', s.id,
        'transactionId', t.id,
        'reference', s.reference,
        'userId', u.id,
        'memberName', coalesce(nullif(trim(concat_ws(' ', u.first_name, u.last_name)), ''), 'DUTSTAR member'),
        'email', u.email,
        'type', s.type::text,
        'currency', s.currency::text,
        'amount', to_char(s.amount_minor / 100.0, 'FM999999999999990.00'),
        'description', coalesce(t.description, ''),
        'paymentMethod', s.payment_method,
        'paymentMethodSummary', s.payment_method_summary,
        'status', CASE WHEN s.status = 'pending_provider_setup' THEN 'pending_review' ELSE s.status END,
        'createdAt', s.created_at
      ))
      ORDER BY s.created_at DESC
    ), '[]'::jsonb) AS rows
    FROM (
      SELECT *
        FROM public.bank_sandbox_requests
       WHERE type = 'withdrawal'
         AND status IN ('pending_review', 'pending_provider_setup')
         AND (p_user_id IS NULL OR user_id = p_user_id)
       ORDER BY created_at DESC
       LIMIT 100
    ) s
    INNER JOIN public.bank_transactions t ON t.id = s.transaction_id
    INNER JOIN public.bank_users u ON u.id = s.user_id
  )
  SELECT jsonb_build_object(
    'summary', jsonb_build_object(
      'registeredUsers', uc.registered_users,
      'activeAccounts', uc.active_accounts,
      'restrictedAccounts', uc.restricted_accounts,
      'suspendedAccounts', uc.suspended_accounts,
      'pendingOperations', tc.pending_operations,
      'ledgerTransactions', tc.ledger_transactions,
      'creditsByCurrency', lt.credits,
      'debitsByCurrency', lt.debits,
      -- Deliberately omit actor/target PII and unrestricted audit text in v1.
      'recentActions', '[]'::jsonb
    ),
    'withdrawalQueue', wq.rows
  )
  FROM user_counts uc
  CROSS JOIN transaction_counts tc
  CROSS JOIN ledger_totals lt
  CROSS JOIN withdrawal_queue wq;
$function$;

ALTER FUNCTION private.dutstar_admin_overview_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_overview_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_overview_v1(text) TO dutstar_admin_read;

-- The API role cannot read any source table or mutate financial/customer records.
REVOKE ALL ON TABLE public.bank_users, public.bank_restrictions,
  public.bank_transactions, public.bank_ledger_entries, public.bank_sandbox_requests
  FROM dutstar_admin_read;
