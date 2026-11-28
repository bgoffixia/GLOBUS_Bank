# DUTSTAR BANK — GLOBUS feature parity tracker

Status: staged integration work; not a production-readiness or live-banking certification.
Baseline: `main` at `4c593bf86487224659eb20c2e3b7a08f426f0866` (2026-11-28).
Integration branch: `feature/dutstar-globus-parity`.
Target: `https://www.bank.dutstar.online`.
Source implementation: `artifacts/api-server/src/routes`.
Destination runtime: Cloudflare Worker `workers/dutstar-bank-api/src/index.ts`, Vite SPA, Clerk and Supabase PostgreSQL.

## Inventory findings

The recovered Express source contains approximately 120 route declarations across customer banking, administration and personal finance modules. The current Worker already contains customer profile provisioning and updates, dashboard, wallets, transactions, transaction PIN setup, Vault session/status/passcode recovery, Paystack subscription initialize/verify/webhook, notifications, support conversation list/create, personal-finance records/accounts/loan applications, and admin access checks. A route-name comparison is only a screening aid: dynamic route patterns, method aliases, request/response contracts and UI wiring require individual verification.

The previous tracker is superseded by this inventory. Do not assume a feature is complete merely because a route exists.

## Integration scope

### Customer experience and settings
- Finish Clerk sign-up/sign-in, email verification, recovery, session expiry/revocation and canonical-host callbacks.
- Verify profile, dashboard, wallet provisioning, ledger-derived balances, transaction filtering/pagination and empty/restricted-account behavior.
- Port/verify receipt preferences, saved payment methods, customer ID lookup and account settings.
- Complete notification preferences, read/clear operations, push configuration/preferences/subscriptions and delivery adapters.
- Complete customer support conversations, message history/replies/read state, rate limits and support-category entitlements.
- Verify receipt rendering/PDF export and historical transaction compatibility.

### Banking workflows — simulation ledger only
- Port transfer inquiry and internal transfer request flows only where the source behavior is safe and supported.
- Require verified Clerk identity, transaction PIN controls, sufficient available balance, integer minor-unit arithmetic, atomic balanced double-entry posting, idempotency keys, limits, restrictions, audit records, concurrency tests and reversal paths.
- Port exchange-rate list/quote and international-transfer request workflows as clearly labelled simulated requests.
- Keep deposits, withdrawals, external settlement, custody and live money movement disabled. Paystack Vault subscription payments are a separate subscription product and must never be treated as wallet funding.

### Private Vault
- Complete passcode set/change/unlock/lock, Clerk first-factor OTP recovery, session expiry/revocation, access entitlements and admin grants.
- Complete encrypted Vault data, transaction notes, wallet controls, email preferences, receipt preferences, transfer alerts and private file access.
- Verify exact legacy encryption key/AAD compatibility before reading or migrating existing ciphertext. Use versioned encryption and tested rollback; do not re-encrypt production data without verified backups and round-trip tests.
- Complete Paystack subscription plans, initialization, verification, webhook HMAC verification, replay/idempotency, renewal management, reconciliation and failure states. Keep provider secrets server-side.

### Administration and operations
- Port all admin summary, account/member search, user profile/status/tier/access/restriction controls, funding-review simulation, ledger/transaction review, audit logs, support inbox, Vault entitlement, settings and approved erasure workflows.
- Require server-side DUTSTAR admin role/allowlist verification, MFA/recent re-authentication for sensitive actions, least-privilege DB access, dual control where appropriate, reason codes and immutable audit events.
- Never trust admin role, actor ID or target authorization supplied by the browser.
- Port personal-finance report/overview/accounts/records/loan applications with strict owner scoping and validated calculations.
- Migrate identity/proof files from Replit storage to private R2 with owner checks, short-lived access, file signature/size validation, retention and deletion controls.
- Replace process timers with idempotent Cloudflare Cron/Workflows and explicit service authorization; add redacted logs, request IDs, metrics, alerts and runbooks.

## Delivery gates

1. Complete source-to-Worker route and UI-call mapping; classify each route as implemented, partial, blocked or intentionally disabled.
2. Port customer read/settings/support features and run contract, auth, RLS, cross-customer isolation and browser tests on preview.
3. Port simulation-only ledger workflows and run atomicity, idempotency, insufficient-funds, restriction, concurrency and reversal tests against a staging database clone.
4. Complete Vault, Paystack subscription, R2 and encryption compatibility tests.
5. Complete admin and personal-finance routes with negative authorization tests, audit verification and dual-control review.
6. Run full typecheck, production build, Worker dry-run, API contract/integration tests, mobile/browser smoke tests, backup/restore and rollback rehearsal.
7. Deploy to production only after preview acceptance and explicit release gate. Preserve the existing GLOBUS production service and customer records.

## Non-negotiable safeguards

- Do not deploy partial feature parity to production or route customers to unfinished endpoints.
- Do not alter GLOBUS production services, credentials, customer data, DNS or encryption keys as part of this work.
- Do not use Railway or Vercel for the DUTSTAR deployment; preserve Cloudflare Workers/Static Assets, Hyperdrive, Supabase PostgreSQL, Clerk and private R2.
- Do not substitute D1 for the existing PostgreSQL database.
- Do not expose secrets or private customer data in source, browser bundles, logs or responses.
- Do not broaden RLS/grants as a shortcut. Every customer write must run in a trusted Worker-created transaction after Clerk JWT verification and must be scoped to the verified subject.
- Do not enable real-money deposits, withdrawals, transfers, custody or settlement. These require separately approved regulated partners, compliance controls, reconciliation and operational authorization.
- A passing CI/deploy workflow is not proof that all customer workflows function. Verify authenticated end-to-end behavior separately.

## Implementation progress on this branch

- Added authenticated `GET /api/bank/receipt-preferences` and `PATCH /api/bank/receipt-preferences`, using the exact shared `ReceiptTemplate` enum and Clerk-subject scoping. Invalid template values and unauthenticated requests are rejected.
- Added authenticated `GET /api/bank/exchange-rates` using the existing `public.bank_exchange_rates` table. This is informational only and does not convert or move balances.
- Confirmed customer support conversation listing/creation, message history/replies and read-state endpoints already exist in the Worker, alongside notification list/read/clear and personal-finance CRUD routes. They should be treated as implemented pending integration tests, not as fully production-certified.
- The Worker still returns `ADMIN_API_NOT_MIGRATED` for admin data-management routes. Saved payment methods, customer ID lookup, rate quote provider, push subscription delivery, private Vault data/file features and several transfer inquiry/request workflows still need route-by-route porting and test coverage.

## Layout, workflow and viewport parity update

- Compared the recovered GLOBUS app shell, navigation, route workflow and scroll-region CSS with the DUTSTAR application shell.
- Preserved the GLOBUS information architecture while retaining DUTSTAR branding, Clerk protection, current Worker API and mobile dashboard shortcuts.
- Updated single-viewport page sizing to use the actual flex layout rather than subtracting a fixed 64/72px header height from `100dvh`.
- Reinforced mobile momentum scrolling, overscroll containment and safe-area-aware bottom clearance for the fixed dashboard toolbar.
- Added `DUTSTAR_GLOBUS_LAYOUT_WORKFLOW_PARITY.md` with the source/destination comparison and device/browser acceptance matrix.
- These are branch-only UI changes pending CI and viewport/browser acceptance; no production deployment has occurred.


## Remaining parity audit (2026-11-28)

- The layout/viewport branch checks subsequently completed successfully: CI run `46157156470` and DUTSTAR verification run `46157156503`.
- Added `DUTSTAR_REMAINING_PARITY_AUDIT.md` with the current Worker dispatch inventory, the 45 source admin route declarations, missing backend operations, and required acceptance/security tests.
- Confirmed the Worker admin API guard is intentionally fail-closed: it verifies allowlisted Clerk identity and returns `ADMIN_API_NOT_MIGRATED` for admin data operations. Do not remove this guard until individual endpoints and negative authorization tests are implemented.
- Confirmed saved payment method source behavior stores encrypted bank account numbers and requires active Vault entitlement; this must not be ported using plaintext storage.
- Customer ID lookup in the source reveals an email after a rate-limited lookup. This is not being copied without a privacy-preserving redesign because it can enable account enumeration.
- A read-only inspection of target Supabase table grants and RLS policies was denied by the connected Supabase tool. No SQL or database change was executed. Database-backed feature work requiring new grants/policies is blocked until access is restored and current policies are verified.
- Full feature parity remains incomplete and this branch remains undeployed. No production customer data, balances, DNS, secrets or GLOBUS production service were changed.

## Current known state

The latest main commit adds the authenticated Vault status endpoint; its CI and DUTSTAR Worker deployment workflows passed. The Worker also contains additional features beyond the old read-only tracker, but full route parity remains incomplete. This branch is a safe integration workspace; no production traffic, DNS or GLOBUS service is changed by creating it.
