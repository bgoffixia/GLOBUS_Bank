# DUTSTAR Bank deployment status

## Intended production target

- Public application: `https://www.bank.dutstar.online`
- Hosting platform: Cloudflare only
- API path: same-origin `/api/*`
- Database: existing DUTSTAR Supabase production project
- Authentication: existing DUTSTAR production Clerk application

No Railway or Vercel deployment is part of the DUTSTAR target.

## Important: this source snapshot is not yet Cloudflare-ready

The copied source currently contains a Node.js Express API server, a Vite React frontend, and workspace tooling originally designed for a managed Node/Replit/Vercel environment. Cloudflare Workers do not run this Express server as a drop-in deployment. A Worker-compatible API entry point and asset-serving configuration must be implemented before publishing this code to Cloudflare.

Do not connect this branch to the production custom domain or deploy it as a Worker until the adaptation and tests below are complete.

## Required implementation work

1. Build the Vite frontend as static assets and configure Cloudflare Workers Static Assets (or the selected Cloudflare Pages/Workers asset pattern) to serve it.
2. Port or wrap the Express API routes and middleware for the Cloudflare Workers runtime. Check Node compatibility for every dependency; do not assume Express, filesystem access, timers, or Node server startup are supported unchanged.
3. Move recurring vault expiry/reminder work out of in-process `setInterval` jobs and into authenticated Cloudflare Cron Triggers or another supported scheduled mechanism.
4. Configure same-origin routing so `https://www.bank.dutstar.online/api/*` reaches the API Worker and all other paths serve the frontend with SPA fallback.
5. Configure Cloudflare secrets/bindings for Supabase, Clerk, Resend, Paystack and encryption material. Keep private keys out of browser-exposed `VITE_*` variables.
6. Preserve the existing production Clerk application and users. Validate production publishable/secret keys, allowed domains, sign-in/sign-up redirects, and session behavior.
7. Validate the Supabase schema and migration history on a production-equivalent branch before any production migration. Do not run migrations automatically at Worker startup.
8. Restore DUTSTAR-specific admin authorization using the approved allowlist and verify authorization server-side.
9. Run workspace typechecks, unit tests, browser tests, security checks, and a preview smoke test before the production cutover.
10. Validate Cloudflare DNS, custom hostname, and TLS/SSL for `www.bank.dutstar.online`. Do not route the bare `bank.dutstar.online` hostname unless explicitly requested.

## Financial safety boundary

The copied application's simulation and internal-ledger behavior must not be represented as external bank settlement or real-money transfer capability. Deposits, withdrawals, and external transfers must remain request/approval or simulated flows unless an authorized regulated partner, required licensing, KYC/AML controls, provider verification, reconciliation, and operational controls are implemented and reviewed.

## Current state

This document records the required Cloudflare migration work. It does not assert that the Worker, domain, SSL, production database, or Clerk configuration has been validated by this copy operation.
