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
- Read-only privilege inspection on 2026-11-29 found that both `anon` and `authenticated` currently have all table-level privileges on `bank_exchange_rates` (including SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, and TRIGGER). RLS is enabled and the only policy is the SELECT-only `dutstar_api_exchange_rates_read` policy for `dutstar_api`, so the broad grants do not currently create a matching row-access path; however, they must be revoked before adding any `authenticated` SELECT policy. `dutstar_api` currently has SELECT only.
- The database advisor reports 10 public tables with RLS enabled but no policies. These tables are fail-closed for roles without a matching policy; each requires a separate access review before adding policies. No broad policies were created.
- The current endpoint still uses the Worker Hyperdrive/pg path; it is not yet using Supabase PostgREST.

- Latest policy/grant read-back: the only policy on `bank_exchange_rates` is `dutstar_api_exchange_rates_read` (`FOR SELECT TO dutstar_api USING (true)`). Both `anon` and `authenticated` have all table-level privileges, while `dutstar_api` has SELECT only. The cutover migration must revoke all table privileges from `anon` and `authenticated`, then grant only SELECT to `authenticated` before creating its SELECT policy.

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
- Read-only Cloudflare production Worker settings for `dutstar-bank-api` confirm `APP_ORIGIN=https://www.bank.dutstar.online`, `CLERK_ISSUER=https://clerk.www.bank.dutstar.online`, and `CLERK_JWKS_URL=https://clerk.www.bank.dutstar.online/.well-known/jwks.json`. `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, and `SUPABASE_EXCHANGE_RATES_ENABLED` are all absent, so the Supabase Data API pilot is not configured or enabled in production. No secret values were read or exposed.
- GitHub Actions validation for code commit `2e5210784c6fbbbdd671220f39bf3385ade421ac` completed successfully: CI run #533 passed the production frontend build, Worker/security regression tests, Clerk–Supabase adapter tests, and mobile Playwright viewport suite; DUTSTAR verification run #459 passed typecheck, frontend build, and Worker bundle/static-asset validation. The deployment job was skipped. Subsequent branch commits in this sequence update documentation only.
- The `role: "authenticated"` custom session claim is already configured and verified in the production Clerk instance. The remaining configuration gate is to register the exact production Clerk issuer with Supabase Third-Party Auth, then verify the issuer/JWKS, SELECT policy, and PostgREST exposure.
- The production Clerk session claim was updated and verified. No Supabase third-party auth integration, database policy, Cloudflare variable, or production Worker was changed during this check.

## Hosted Supabase provider-registration route
- Supabase's current Custom OIDC guide documents a hosted Management API alternative to the Dashboard: create a Personal Access Token, then call `POST /v1/projects/{ref}/config/auth/third-party-auth` with the Clerk issuer in `oidc_issuer_url`. The provider can later be listed or deleted with the corresponding Management API endpoints.
- This is a hosted-project route; the Supabase CLI/config.toml route is not a substitute for custom OIDC on hosted projects.
- The connected Supabase MCP actions available in this workspace do not expose the Management API endpoint and do not expose a retrievable Personal Access Token. Do not attempt to extract connector credentials or store a PAT in frontend code, Git, or an ordinary Worker variable.
- The Clerk production domain currently reports complete DNS and SSL for `www.bank.dutstar.online`, with frontend API host `clerk.www.bank.dutstar.online`. The OIDC discovery document at `https://clerk.www.bank.dutstar.online/.well-known/openid-configuration` could not be retrieved through the available verification channel, so its exact issuer and JWKS URI remain unverified. Do not substitute a guessed issuer.
- Once an authorized server-side Management API credential is available through a secure secret mechanism, register the verified issuer, read back the provider list, and validate the issuer/JWKS and a freshly minted production Clerk session JWT before applying the exchange-rate SELECT-only policy or enabling the Worker flag.

## Latest issuer and Management API validation
- Supabase's create-third-party-auth endpoint requires the `auth:write` OAuth scope; a fine-grained PAT must include the `auth_config_write` permission. The endpoint accepts `oidc_issuer_url` and returns the created integration record on HTTP 201.
- Clerk's current documentation says its production Frontend API exposes authorization-server metadata at `/.well-known/oauth-authorization-server` and OIDC discovery at `/.well-known/openid-configuration`. The configured production FAPI host is `https://clerk.www.bank.dutstar.online`; the exact discovery response and its returned `issuer` value could not be retrieved by the available web fetcher. This is a fetch limitation, not proof the endpoint is absent.
- Do not assume the configured Worker `CLERK_ISSUER` is the issuer value Supabase must trust until it is compared against the discovery document and an actual production Clerk session token's `iss` claim. Keep the Worker feature flag unset and do not create a guessed third-party provider entry.
- Read-only Supabase project metadata confirms the API base URL is `https://pqarxcnoarfjbyjymepe.supabase.co` and an active publishable key is available. Neither value has been added to the production Worker yet; no Worker settings or secrets were changed in this validation.

## Rollback

If the Data API path fails validation, restore the Worker endpoint to its existing Hyperdrive/pg implementation. Do not remove the legacy policy or revoke `dutstar_api` grants as part of this first slice. Revert the new authenticated policy and grants only after confirming the Data API path is no longer used.

## Explicit exclusions

This proposal does not migrate profile, wallet, transaction, ledger, admin, Paystack, saved-payment-method, identity-document, or push-subscription access. Those require separate policy and column-level reviews. It does not authorize applying migrations, deploying the Worker, enabling money movement, or changing production customer data.


## User-confirmed Supabase Auth provider status (2026-11-29)
- The user confirms that Clerk is already connected in the DUTSTAR Supabase Authentication provider settings. Treat provider registration as completed; do not request a Supabase Management API token or attempt to register a duplicate provider.
- The remaining integration checks are runtime alignment: compare the exact Clerk issuer in production session JWTs with the registered Supabase provider issuer, then verify the narrowly scoped exchange-rates API path. Do not infer successful JWT trust solely from the provider appearing in the dashboard.
- A fresh read-only Cloudflare Worker settings check still shows `APP_ORIGIN`, `CLERK_ISSUER`, and `CLERK_JWKS_URL`, but no `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, or `SUPABASE_EXCHANGE_RATES_ENABLED`. No Worker variables, secrets, database grants, policies, or deployment were changed in this check.


## Production Clerk and Supabase validation checkpoint (2026-11-29)
- Clerk production application metadata confirms the production instance publishable-key environment and custom Frontend API host `https://clerk.www.bank.dutstar.online`; the configured custom domain's DNS and SSL status are complete.
- Production Clerk session configuration read-back confirms `claims.role = "authenticated"` and retains the reverification claim.
- The user confirms Clerk is already connected in Supabase Authentication > Third-Party Auth. No duplicate provider registration is needed.
- Worker source validates the JWT `iss` against `CLERK_ISSUER`, checks `azp`, signature, expiry and role before using the exchange-rates Supabase path. Actual live session-token issuer comparison is still pending because no production session JWT is available to inspect; do not ask the user to paste a token into chat.
- The Supabase security advisor currently reports 10 RLS-enabled tables with no policies. This is fail-closed for roles without matching policies, but each table remains a separate review item. Do not add broad policies. Existing exchange-rate RLS/grants remain unchanged.
- Current PR #37 remains open and draft. The latest head's frontend typecheck/production build passed; Cloudflare Worker build and a separate CI build were still running at the time of this checkpoint. Production deployment was skipped.
- Production Worker does not yet have `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, or `SUPABASE_EXCHANGE_RATES_ENABLED`. No Worker settings, secrets, database grants, policies, customer data, or balances were changed during this checkpoint.


## Exchange-rate RLS hardening applied (2026-11-29)
- Applied migration `dutstar_exchange_rates_authenticated_read_only` to the DUTSTAR Supabase project.
- Revoked all table privileges on `public.bank_exchange_rates` from `anon` and `authenticated`, then granted only SELECT to `authenticated`.
- Added `dutstar_authenticated_exchange_rates_read` SELECT policy for `authenticated`; preserved the existing `dutstar_api_exchange_rates_read` policy and SELECT grant.
- Read-back confirmed RLS remains enabled, both SELECT policies exist, and the only direct table grants for `anon`, `authenticated`, and `dutstar_api` are authenticated SELECT and dutstar_api SELECT. Anonymous has no table grants.
- This migration is limited to the exchange-rate table. It does not change any other table, Worker setting, deployment, account, balance, or payment flow.
- The Supabase Data API feature flag remains disabled pending confirmation of the actual production Clerk JWT issuer and a live endpoint test. The production Worker still uses its existing Hyperdrive path by default.


## Cloudflare preview build remediation (2026-11-29)
- Investigated the Workers Builds failure. The project build command completed successfully; the failure occurred at the preview command because the build trigger ran from repository root while the Worker Wrangler config is under `workers/dutstar-bank-api/wrangler.jsonc`.
- Updated the Cloudflare Workers Builds trigger preview command to `npx wrangler preview --config workers/dutstar-bank-api/wrangler.jsonc` and manually queued a fresh preview build for commit `30c9ea8dd0071fc1d18c8f1f466ceb83fb8ebf2f` (build UUID `7185c953-0cec-4d4c-ba83-c3dc91ded34d`). It was queued at the time of this note; success is not yet confirmed. This is a branch preview, not a production deployment.
- Security follow-up: the Workers Builds trigger's `DATABASE_URL` is currently marked non-secret in build metadata. Treat the database credential as exposed to principals with build-metadata access. Rotate the Supabase database password in a coordinated change, update the actual production connection secret(s), and change the build variable to `is_secret=true` or remove it if the build does not require it. Do not print the credential in logs or documentation. No password rotation was performed in this step because it would require coordinated updates to active database connections.
- The Supabase exchange-rate RLS hardening described above is applied and verified. The Supabase Data API feature flag remains off; production deployment remains skipped.
