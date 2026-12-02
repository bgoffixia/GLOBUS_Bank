-- Include pending deposit requests in the administrator review queue.
-- Read-only capability; the Worker still verifies Clerk allowlisting and role permission.
BEGIN;

CREATE OR REPLACE FUNCTION private.dutstar_admin_ledger_requests_read_v1(p_user_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT coalesce(jsonb_agg(
    jsonb_strip_nulls(jsonb_build_object(
      'id', q.id,
      'transactionId', q.transaction_id,
      'reference', q.reference,
      'userId', q.user_id,
      'memberName', coalesce(nullif(trim(concat_ws(' ', q.first_name, q.last_name)), ''), 'DUTSTAR member'),
      'email', q.email,
      'type', q.type,
      'currency', q.currency,
      'amount', to_char(q.amount_minor / 100.0, 'FM999999999999990.00'),
      'description', coalesce(q.description, ''),
      'paymentMethod', q.payment_method,
      'paymentMethodSummary', q.payment_method_summary,
      'status', CASE WHEN q.status = 'pending_provider_setup' THEN 'pending_review' ELSE q.status END,
      'createdAt', q.created_at
    )) ORDER BY q.created_at DESC
  ), '[]'::jsonb)
  FROM (
    SELECT s.id,s.transaction_id,s.reference,s.user_id,
           u.first_name,u.last_name,u.email,
           s.type::text AS type,s.currency::text AS currency,s.amount_minor,
           t.description,s.payment_method,s.payment_method_summary,s.status,s.created_at
      FROM public.bank_sandbox_requests s
      JOIN public.bank_transactions t ON t.id=s.transaction_id
      JOIN public.bank_users u ON u.id=s.user_id
     WHERE s.type IN ('deposit','withdrawal')
       AND s.status IN ('pending_review','pending_provider_setup')
       AND (p_user_id IS NULL OR s.user_id=p_user_id)
     ORDER BY s.created_at DESC
     LIMIT 100
  ) q;
$function$;

ALTER FUNCTION private.dutstar_admin_ledger_requests_read_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_ledger_requests_read_v1(text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_write;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_ledger_requests_read_v1(text)
  TO dutstar_admin_read;

COMMIT;
