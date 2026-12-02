# DUTSTAR Cloudflare Worker

Cloudflare Worker API for `https://www.bank.dutstar.online`.

This document describes the Worker source on the integration branch. It is not a statement that this branch has been deployed to production.

## Current customer API surface

- Health and identity: `GET /health`, `GET /api/healthz`, `GET /api/session`.
- Customer profile and dashboard: `GET /api/bank/me`, `GET /api/bank/profile`, `GET /api/bank/dashboard`, and signup-profile completion/update routes.
- Wallet and history: `GET /api/bank/wallets`, `GET /api/bank/transactions`. Balances are derived from ledger rows; this does not authorize ledger posting or settlement.
- Receipt and rates: authenticated `GET/PATCH /api/bank/receipt-preferences` and read-only `GET /api/bank/exchange-rates`.
- Personal Finance: owner-scoped account and record CRUD, loan-application request/withdrawal workflow, and `GET /api/bank/personal-finance/overview`. Loan requests are in-app records, not approvals or disbursements.
- Support and notifications: customer-scoped general-support conversations/messages, notification inbox operations, and notification preferences guarded by a valid Vault session where required.
- Transaction PIN and Private Vault: PIN verification/setup flows, Vault status and session operations, passcode recovery, and subscription initialization/verification.
- Paystack Vault webhook: signature verification, provider-side transaction verification, event idempotency, and owner-scoped subscription updates.
- Admin: `/api/bank/admin/access` is an access/role gate, not a complete admin workspace or a substitute for per-action authorization.
- Saved payment methods: metadata-only list/delete handlers are present but remain fail-closed until dedicated owner-scoped RLS policies, exact grants, encryption/key lifecycle and cross-customer tests are approved.

Unknown `/api/*` routes return `503 BANKING_API_NOT_READY`. No live deposits, withdrawals, external settlement, or customer-to-customer money movement are enabled by this Worker.

## Integration-branch additions

This branch adds:
- Receipt preference GET/PATCH and the database migration for the complete 11-layout catalog plus a narrow column-level Worker update grant.
- Read-only exchange-rate GET.
- Personal Finance overview GET and bounded signed-64-bit minor-unit validation.
- A follow-on signed-identity RLS migration for the remaining 26 customer-owned Worker policies.

The follow-on database migrations are branch-only. They have not been applied to production. Do not deploy this branch until the database migrations have been reviewed and applied in a controlled release, all checks pass, and the production owner approves.

## Optional Supabase Data API pilot

The exchange-rate endpoint has an opt-in Clerk-authenticated Supabase PostgREST adapter on this branch:
- `SUPABASE_EXCHANGE_RATES_ENABLED` must be exactly `true`; otherwise the existing Hyperdrive/pg query remains the default.
- When enabled, the Worker requires the already-verified Clerk session JWT to contain `role: authenticated`, then sends that same JWT with the Supabase publishable key to the fixed read-only exchange-rate projection.
- The adapter requests only `source_currency,destination_currency,rate,updated_at`; it does not accept caller-controlled table names, filters, or SQL.
- Data API errors fail closed with 503 and do not fall back to Hyperdrive while the flag is enabled.
- The pilot is not ready for production activation until Supabase Third-Party Auth is configured for the production Clerk issuer, the matching `authenticated` SELECT RLS policy and Data API exposure are reviewed, and cross-role access tests pass.
- No production Supabase policy or Worker variable has been changed. Keep the feature flag unset/false until a separately approved cutover.

CI includes unit coverage for fixed projection, Clerk bearer forwarding, HTTPS-only project URL, malformed/error responses, and the Worker fail-closed feature-flag path.

## Authentication and database identity

- The Worker verifies Clerk JWT signatures and core claims against the configured issuer/JWKS.
- Customer database operations use the verified Clerk subject; the Worker signs a short-lived HMAC identity envelope and sets it transaction-locally as `app.dutstar_identity_token`.
- `DB_IDENTITY_HMAC_SECRET` is mandatory for every customer database transaction. If it is missing, the Worker fails closed instead of silently falling back to the legacy setting.
- The legacy `app.clerk_user_id` setting is still set for compatibility with policies not yet migrated. It is not a cryptographic identity proof and must not be used as an authorization source after the signed-identity policy cutover.
- `dutstar_api` is a non-login, non-superuser, non-BYPASSRLS database role. RLS policies must remain owner-scoped and least-privilege.
- Never expose arbitrary SQL execution, client-controlled identity settings, database credentials, Clerk secrets, HMAC secrets, encryption keys, or payment secrets to the browser.

## Cloudflare bindings

The checked-in `wrangler.jsonc` is the source of truth for Worker environments:
- `DB`: Supabase PostgreSQL through the configured Hyperdrive binding.
- `PRIVATE_FILES`: private R2 bucket for authorized object workflows.
- `ASSETS`: frontend build output at `artifacts/globus-bank/dist/public`.
- Clerk issuer/JWKS and application origin are configured per environment.

The preview workflow must not deploy without the required database and assets bindings. Preview and production secrets must be managed separately through Cloudflare secret bindings, never written to Git or frontend variables.

## Release safeguards

- Production currently runs the existing `main` Worker. This integration branch is not deployed.
- Do not apply branch migrations directly to production without reviewing migration order, exact RLS definitions, grants, and rollback.
- Keep saved payment methods disabled until encryption and isolation requirements pass.
- Keep transfers simulation-only. Do not enable deposits, withdrawals, custody, or external settlement based on subscription checkout or a simulation ledger.
- Preserve existing customer records, Clerk identities, encryption keys, balances and the stable production dashboard.
- Run CI, Worker/static-asset verification, browser tests, cross-customer isolation tests, and post-deploy smoke tests before any controlled cutover.


## Cloudflare Build trigger

Cloudflare Builds invokes the Worker configuration from the repository root. The build trigger's preview deploy command must therefore include the checked-in configuration path:

```sh
npx wrangler preview --config workers/dutstar-bank-api/wrangler.jsonc
```

Do not run `wrangler preview` from the repository root without `--config`; that does not select the DUTSTAR Worker configuration. A successful preview build is not a production deployment. Preview environments must have their own safe bindings and secrets; missing production-only bindings are expected to be unavailable in previews.


## Public recovery and transfer-inquiry API

The Cloudflare Worker exposes the public compatibility endpoints
`POST /api/bank/customer-id/lookup`,
`GET /api/bank/transfer-inquiries/:token`, and
`POST /api/bank/transfer-inquiries/:token/messages`.

These routes are unauthenticated by design, so they use a strongly consistent
SQLite-backed Durable Object rate limiter keyed by a SHA-256 hash of Cloudflare's
trusted connecting IP. Customer-ID lookup is limited to 8 requests per 15-minute
fixed window; inquiry-link reads and messages share a 12-request per 15-minute
window. The raw IP is not stored. If the limiter binding is unavailable, the
routes fail closed.

The Worker calls only narrow SECURITY DEFINER functions for the public database
operations. The `dutstar_api` role receives EXECUTE on those functions, not
direct access to inquiry-link rows. Inquiry tokens are SHA-256 hashed before
database use; expiry, revocation, transfer-category ownership, message insertion,
and conversation updates are checked atomically. Clerk OTP remains the only
supported Private Vault passcode recovery flow.
