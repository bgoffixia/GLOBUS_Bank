# DUTSTAR: first Clerk–Supabase Data API migration slice

Status: proposal only. This document does not apply a production migration or change the live Worker.

## Scope

First endpoint: `GET /api/bank/exchange-rates`.

Current Worker behavior:
- Verifies the Clerk session in the Worker.
- Reads `source_currency`, `destination_currency`, `rate::text`, and `updated_at`.
- Orders by source and destination currency.
- Performs no writes and does not calculate or move customer balances.

Production database facts checked during the read-only review:
- `bank_exchange_rates` has RLS enabled.
- Existing policy `dutstar_api_exchange_rates_read` is SELECT-only and applies to `dutstar_api` with `USING (true)`.
- The `authenticated` role has table grants but currently has no matching RLS policy.
- Read-only privilege inspection on 2026-11-29 found that `authenticated` currently has SELECT, INSERT, UPDATE, and DELETE table privileges on `bank_exchange_rates`. RLS is enabled and there is no matching `authenticated` policy, so those grants do not currently bypass RLS; however, they are broader than the intended read-only API surface and must be narrowed as part of the approved endpoint switch.
- The database advisor reports 10 public tables with RLS enabled but no policies. These tables are fail-closed for roles without a matching policy; each requires a separate access review before adding policies. No broad policies were created.
- The current endpoint still uses the Worker Hyperdrive/pg path; it is not yet using Supabase PostgREST.

## Proposed migration, only when the endpoint is switched

Do not apply this policy ahead of the application change. The intended policy is:

```sql
BEGIN;

-- Keep this table read-only through the Supabase Data API.
REVOKE ALL PRIVILEGES ON TABLE public.bank_exchange_rates
  FROM anon, authenticated;
GRANT SELECT ON TABLE public.bank_exchange_rates TO authenticated;

DROP POLICY IF EXISTS dutstar_authenticated_exchange_rates_read
  ON public.bank_exchange_rates;

CREATE POLICY dutstar_authenticated_exchange_rates_read
  ON public.bank_exchange_rates
  FOR SELECT
  TO authenticated
  USING (true);

COMMIT;
```

The existing `dutstar_api` policy and grants remain unchanged during the initial compatibility window. The anon role receives no table privileges. Confirm schema USAGE and PostgREST exposure before rollout.

## Worker integration requirements

1. Configure the supported Clerk third-party authentication integration in Supabase.
2. Obtain the active Clerk session token on the server-side request path; do not accept a caller-supplied arbitrary token or user ID.
3. Initialize the Supabase client with the public project URL/key and pass the verified Clerk session JWT using the client's access-token callback.
4. The Clerk JWT must carry the Supabase-compatible `role: authenticated` claim. Do not use a legacy JWT template that shares the Supabase JWT signing secret.
5. Select only `source_currency,destination_currency,rate,updated_at`; order by `source_currency,destination_currency`.
6. Preserve the existing JSON response contract and no-store behavior.
7. Keep the existing Worker PostgreSQL implementation available as the rollback path until parity and security tests pass.

## Required tests before merge/deploy

- Valid Clerk session can read exchange rates.
- Missing, expired, invalid-signature, wrong-issuer, or wrong-authorized-party token is denied.
- Anonymous role cannot read the table.
- Authenticated role cannot INSERT, UPDATE, DELETE, or TRUNCATE.
- Authenticated query returns only the four endpoint columns.
- Empty result and database failure preserve the documented response behavior.
- Existing `dutstar_api` endpoint remains functional during the compatibility window.
- No customer identifiers, secrets, or bearer tokens appear in logs.

## Production readiness check — 2026-11-29

Read-only checks against the connected production services found:
- Clerk application `DUTSTAR BANK` has both development and production instances; production domain `www.bank.dutstar.online` reports DNS, SSL, and mail status complete.
- Production Clerk session configuration was updated and read back successfully: it retains `claims.reverification_id` and now also declares `role: "authenticated"`. This satisfies the Clerk token-claim prerequisite, but does not register Supabase Third-Party Auth or prove that Supabase trusts the production Clerk issuer/JWKS.
- Therefore the Worker Data API feature flag MUST remain unset/false. If enabled now, the adapter intentionally returns `503 SUPABASE_AUTH_CLAIM_NOT_CONFIGURED`.
- Supabase project `DUTSTAR` is `ACTIVE_HEALTHY`. This project-health check does not establish that Clerk Third-Party Auth is registered or that the required production RLS policy is present.
- The next configuration gate is to add the `role: "authenticated"` custom session claim in the production Clerk instance, confirm Supabase Third-Party Auth trusts the exact production Clerk issuer/JWKS, and verify the SELECT policy and PostgREST exposure. These are live authentication/security settings and require explicit production-change approval before editing.
- The production Clerk session claim was updated and verified. No Supabase third-party auth integration, database policy, Cloudflare variable, or production Worker was changed during this check.

## Rollback

If the Data API path fails validation, restore the Worker endpoint to its existing Hyperdrive/pg implementation. Do not remove the legacy policy or revoke `dutstar_api` grants as part of this first slice. Revert the new authenticated policy and grants only after confirming the Data API path is no longer used.

## Explicit exclusions

This proposal does not migrate profile, wallet, transaction, ledger, admin, Paystack, saved-payment-method, identity-document, or push-subscription access. Those require separate policy and column-level reviews. It does not authorize applying migrations, deploying the Worker, enabling money movement, or changing production customer data.
