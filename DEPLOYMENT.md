# DUTSTAR Bank — Cloudflare deployment

## Target

- Customer site: `https://www.bank.dutstar.online`
- Platform: Cloudflare Workers Static Assets + Cloudflare Containers
- API: same-origin `/api/*`, forwarded by the Worker to a Node.js API container
- Database: existing Supabase PostgreSQL through a server-side direct connection string
- Authentication: existing production Clerk application; preserve all current Clerk users
- Admin allowlist: `agbodave807@gmail.com`, `offixiatoolz@gmail.com`

No Railway or Vercel deployment is used.

## Architecture

1. Vite builds the React application into `artifacts/globus-bank/dist/public`.
2. Cloudflare Workers Static Assets serves the frontend and SPA routes.
3. The `dutstar-bank-api` Worker forwards `/api/*` to a single Cloudflare Container running the copied Express API on port 8080.
4. The Worker requires a server-side Supabase PostgreSQL connection string and passes it into the API container as `SUPABASE_DATABASE_URL`. It accepts the existing Cloudflare secret `DATABASE_URL` or the newer `SUPABASE_DATABASE_URL`; use a direct or session-pooler connection string with SSL required. Hyperdrive bindings are Worker-only and are not assumed to be available inside the container.
5. The container receives secrets at runtime from Worker bindings. Secrets are not included in the frontend bundle or committed to Git.
6. An hourly Cloudflare Cron Trigger calls the authenticated maintenance endpoint for Private Vault expiry and reminder processing. The production container skips startup customer-ID backfills and does not run process-local maintenance timers.
7. The existing `PRIVATE_FILES` R2 bucket binding is retained. The copied source still includes unused Replit sidecar-based private-object-storage helpers; they are not wired into the current API routes and must be ported to R2 before any document or payment-proof upload route is enabled.

The Cloudflare `durable_object` Container scheduling policy is currently in public beta. The account must have access to Containers and the deployment must be preview-tested before production routing is changed.

Cloudflare Containers require outbound Internet access for the existing Supabase, Clerk, Resend and Paystack integrations. Container instances can stop and restart; all durable state remains in Supabase, never on container disk.

## Required Cloudflare configuration

### Public variables

- `CLERK_PUBLISHABLE_KEY`: existing production Clerk publishable key.
- `DUTSTAR_APP_ORIGIN=https://www.bank.dutstar.online`
- `DUTSTAR_ADMIN_EMAILS=agbodave807@gmail.com,offixiatoolz@gmail.com`
- `DUTSTAR_ADMIN_CLERK_IDS`: optional, verified Clerk user IDs if ID-based admin grants are used.
- `DUTSTAR_SECURITY_EMAIL_FROM=no-reply@globus.website`: uses the existing verified `globus.website` Resend domain while email templates display DUTSTAR Bank.
- `DUTSTAR_CUSTOMER_EMAIL_SENDER_DOMAIN=globus.website`: existing verified sender domain; replace only after a DUTSTAR domain is verified in Resend.
- `PAYSTACK_VAULT_RECURRING_ENABLED`: leave false until Paystack recurring setup is verified end to end.

### Worker secrets

- `CLERK_SECRET_KEY`: secret key for the existing production Clerk application.
- `SESSION_SECRET`: existing secret used by Private Vault session handling; it is passed through unchanged.
- `PAYSTACK_WEBHOOK_SECRET`: existing webhook verification secret; it is passed through unchanged.
- `BANK_DETAILS_ENCRYPTION_KEY`: required only for the saved-bank-account encryption module. It is not currently listed among the existing Worker secrets; do not invent or rotate a key if existing encrypted records may exist.
- `DUTSTAR_MAINTENANCE_SECRET`: long random secret used only by the scheduled maintenance request.
- `RESEND_API_KEY`: Resend API key. It is not currently listed among the existing Worker secrets and must be configured before Resend email delivery can work.
- `PAYSTACK_SECRET_KEY`: Paystack secret key.
- `DATABASE_URL` or `SUPABASE_DATABASE_URL`: existing `DATABASE_URL` is already configured on the current Worker; the new code supports it as a fallback. Use a direct Supabase PostgreSQL or session-pooler URL with SSL required. The value is never exposed to the browser.

The existing `DUTSTAR` Resend API key is present in the Resend account but its secret value is not available through the key-list operation; the Cloudflare Worker currently has no `RESEND_API_KEY` secret. Add the existing key to Worker secrets before email delivery can be tested.

The frontend build needs the public `VITE_CLERK_PUBLISHABLE_KEY` repository variable. `VITE_CLERK_PROXY_URL` is set to `https://www.bank.dutstar.online/api/__clerk`. Never put Clerk secret, database, encryption, Resend or Paystack secrets in a `VITE_*` variable.

## Database and identity safeguards

- No production migration is run by Worker startup or this branch.
- Startup customer-ID backfill is disabled for the Cloudflare container.
- Existing Supabase data and Clerk users are not recreated or deleted.
- New verified-email accounts receive a seven-character customer ID beginning with `DUT`; existing customer IDs are left unchanged. Wallet reference labels use the DUTSTAR `DUT-` prefix.
- Validate the copied Globus schema against the existing DUTSTAR production schema on a production-equivalent Supabase branch before any cutover.
- Preserve the existing encryption key. Changing the key without a separately tested re-encryption plan can make previously encrypted customer details unreadable.
- Validate the allowlist against verified primary Clerk email addresses and server-side authorization.

## Before production cutover

1. Confirm the existing `DATABASE_URL` secret (or a new `SUPABASE_DATABASE_URL` secret) points to the intended Supabase project and that the container can establish a TLS-protected database connection.
2. Confirm all required Worker secrets are present without exposing their values.
3. Confirm the Clerk production publishable/secret keys, custom domain, email verification and redirect URLs.
4. Confirm the Resend sender address and customer sender domain are verified.
5. Confirm Paystack webhook signature verification and the recurring feature flag state.
6. Run CI and browser sign-in/sign-up tests. Database integration suites (identity resolution, financial-access and ledger invariants) require a disposable PostgreSQL test database with the matching migrations and are not run against production.
7. Run a read-only production schema compatibility check before applying any reviewed migration.
8. Deploy to an isolated preview with a non-production database first; verify cold starts, API routing, authentication, dashboard, support, vault and scheduled maintenance.
9. During cutover, remove the existing more-specific `www.bank.dutstar.online/api/*` route to the old Worker, then attach `www.bank.dutstar.online/*` to this Worker so its API proxy and static assets both receive traffic. Validate DNS, route attachment and TLS for `www.bank.dutstar.online`. Do not route `bank.dutstar.online` unless explicitly requested.

## Financial product scope

The copied app's balances and member transfers are internal ledger records. They are not proof of external bank settlement, custody, deposit, payout or transfer. Do not enable real-money claims or external payment flows without an authorized regulated partner, applicable licensing, KYC/AML controls, provider verification, reconciliation and security review.

## Current branch status

This configuration and code are prepared on `dutstar/fresh-globus-copy` for review. The production Worker, DNS route, Supabase schema and Clerk account have not been changed by these commits. The Worker/Container image has not yet been deployed or smoke-tested against the production database.
