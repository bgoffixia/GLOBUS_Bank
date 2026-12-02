# DUTSTAR BANK feature-parity implementation tracker

Status: implementation tracker for the staged migration branch. This is not a production-readiness or live-banking certification.

Source repository: `bgoffixia/GLOBUS_Bank`
Migration branch: `dutstar/express-route-parity`
Current verified commit: `ffda7f7c597820bfa879f998e33f5a745eece0ea` (CI run 902 passed)
Target: `https://www.bank.dutstar.online`
Legacy production: GLOBUS remains unchanged.

## Verified migration baseline

- Latest branch CI run: passed (run 902; commit `ffda7f7c597820bfa879f998e33f5a745eece0ea`).
- Latest DUTSTAR verification run: passed (run 46052209263).
- Typecheck, frontend production build, Worker/static-asset dry-run, and existing CI regression suite passed on the current branch head.
- Worker source implements authenticated, read-only routes: `GET /api/session`, `GET /api/bank/me`, `GET /api/bank/dashboard`, `GET /api/bank/wallets`, and `GET /api/bank/transactions`.
- The Worker now implements a substantial set of authenticated customer and admin routes. Remaining routes still fail closed rather than silently proxying to Express.
- Customer read queries use verified Clerk JWT subject, parameterized SQL, a transaction-local customer context, and the non-login `dutstar_api` database role.
- Live database audit confirms `dutstar_api` is NOLOGIN, NOSUPERUSER, NOBYPASSRLS. Its current grants are read-only and limited to the read-model tables. Seven read policies exist for profile, wallets, transactions, ledger entries, restrictions, sandbox requests, and exchange rates.
- RLS is enabled on all 27 `bank_*` tables. Public API roles still have legacy table grants, but no broad customer policies; RLS therefore remains an important control and must be retested after any policy/grant change.
- The initial Worker baseline had vault, deposits, and withdrawals disabled. The current parity branch adds partial Vault operations and admin-reviewed internal-ledger deposit/withdrawal requests. It remains a simulation-only API, not a real-money banking or settlement system.

## Feature parity matrix

| GLOBUS feature area | DUTSTAR migration state | Required completion work |
|---|---|---|
| Branding, landing page, authentication screens | Partially ported | Complete browser testing on canonical DUTSTAR domain; verify all links, redirects, PWA assets, and mobile layouts |
| Clerk registration, login, session, OTP | Infrastructure configured; Worker JWT validation implemented | End-to-end Clerk sign-in/sign-up, email OTP, recovery, session expiry/revocation, allowed-origin and callback tests |
| Customer profile | Read-only API route implemented | Verify profile field mapping, customer linking, updates, validation, and audit trail |
| Dashboard | Read-only dashboard API implemented | Wire frontend to Worker API and test empty/new/existing accounts, restrictions, tiers, and error states |
| Wallets and balances | Read-only wallet API implemented; balance derived from ledger | Reconcile all currencies and ledger-derived balances against source; verify pending/reserved amounts |
| Transaction history and receipts | Read-only transaction API implemented | Verify filtering, pagination, receipt templates, PDF generation, privacy and historical compatibility |
| Internal transfers | Legacy member-to-member endpoint explicitly retired with HTTP 410 | Keep retired unless a separately approved internal transfer product is specified; no external settlement is implied |
| Deposits and withdrawals | Customer request + admin approval handlers and fixed-purpose SQL procedures added on `dutstar/express-route-parity`; internal ledger only | Apply migration after review; test approval/rejection, concurrent requests, reservations, ledger balancing and cross-customer isolation. No external payout or live settlement |
| Transaction PIN | Customer PIN setup/change and request/admin verification use scrypt, failed-attempt counters and lockout | Complete reset parity and recovery tests; validate PIN flows with real authorized accounts |
| Private Vault | Sessions, passcode initialize/unlock/reset/change, encrypted note CRUD, wallet controls, email/receipt preferences and transfer-email toggle implemented; billing and admin entitlements partially implemented | Complete advanced email branding/preferences, transfer alert delivery, admin grants/revocation parity, private-file storage and full contract tests |
| Paystack Vault subscription | One-time checkout initialization, verification, signed webhook and subscription-management email for existing recurring subscriptions implemented; new recurring checkout remains disabled | Complete lifecycle reconciliation, cancellation-state sync, provider-event replay/failure tests and end-to-end provider verification |
| Customer notifications | Notification list/read/clear, email preferences and individually configurable push category preferences implemented; general security notifications remain mandatory | Configure an approved push provider and port push subscription lifecycle, delivery adapters, retries and deduplication |
| Support conversations/messages | Customer conversation creation/list/messages/read plus admin support inbox, bounded message reads, permission-gated replies/read state and audit trail implemented | Complete attachment handling, staff assignment/escalation, notification delivery and full admin support contract tests |
| Personal finance tools | Report and loan-application API slices are partially ported | Complete all finance workspace routes and data ownership controls; validate calculations and export privacy |
| Admin workspace and customer management | Verified Clerk primary-email allowlist, role permissions, summary/list reads, customer detail, audit/settings/restriction reads, restriction mutations, erasure workflow and deposit/withdrawal queue review exist | Port remaining exchange-rate/wallet migration, Vault grants, customer mutations, funding review, transaction corrections/status, support admin and other route actions |
| Account restrictions and tier controls | Restriction reads plus create/remove and customer access-control mutations are implemented with admin permissions and PIN checks | Complete account-tier, wallet-status and transaction-status parity; test effective dates, expiry, notifications and audit logging |
| Identity documents/private storage | Not ported; Replit storage dependency remains in source | Migrate to private R2 with owner-scoped short-lived access, file signature checks, size limits, retention and deletion tests |
| Scheduled jobs | Not ported | Replace process timers with idempotent Cloudflare Cron/Workflows and explicit service authorization |
| Encryption compatibility | Not verified end-to-end | Verify legacy ciphertext decrypts using the exact original key/AAD; establish versioned dual-read/write and tested rollback before data migration |
| Observability and operations | Basic health endpoint only | Add structured redacted logs, metrics, alerts, request IDs, provider reconciliation monitoring and incident/rollback runbooks |


## Current working-branch delivery — 2026-12-02

Branch: `dutstar/express-route-parity`, based on the DUTSTAR production-release-candidate branch. The original `bgoffixia/Globus` repository is unchanged.

### Added in this branch
- `POST /api/bank/ledger-requests`: authenticated deposit/withdrawal request submission, six-digit transaction PIN verification, PIN lockout, amount validation using integer minor units, idempotency, customer/wallet restrictions and saved withdrawal destination ownership checks.
- `PATCH /api/bank/admin/ledger-requests/:requestId`: allowlisted admin, role permission `admin:funding:review`, administrator transaction PIN and fixed-purpose database review function.
- `GET /api/bank/admin/ledger-requests`: bounded read-only queue includes both pending deposits and withdrawals.
- `PATCH /api/bank/vault/passcode`: changes the four-digit Vault passcode only with an active entitled Vault session, then revokes previous Vault sessions.
- `POST /api/bank/vault/paystack/manage-renewal`: sends the Paystack subscription-management email for an existing linked recurring subscription.
- `GET /api/bank/exchange-rates/quote`: authenticated, read-only direct/inverse quotes from the configured rate table.
- Legacy `GET/POST /api/bank/international-transfer-requests` return HTTP 410; the Worker does not create international payout requests.
- Vault transfer-email, email-alert, receipt-template and push-category preference routes; general security notifications remain mandatory while push categories mirror the source's individual settings. Push provider/subscription delivery remains unconfigured.
- Admin support inbox list, message history, reply and mark-read routes use separate support read/write permissions and fixed-purpose database functions owned by the non-login admin function role.
- Supabase migration `20261202101500_dutstar_customer_ledger_requests.sql`: signed-identity customer request procedure and administrator approval procedure. Approvals post balanced internal-ledger entries; withdrawals reserve balances until review.
- Legacy `POST /api/bank/transfers`, `POST /api/bank/external-transfers`, and `POST /api/bank/incoming-external-transfers` explicitly return HTTP 410. They do not initiate external settlement.
- Static security regression tests for the new customer and administrator ledger workflows.

### Additional Vault parity port — 2026-12-02

- Added administrator Vault entitlement grant/revocation endpoints at `POST /api/bank/admin/vault-entitlements` and `DELETE /api/bank/admin/vault-entitlements/:userId`. They require the allowlisted admin role, `admin:vault:write`, administrator transaction PIN, a reason, and fixed-purpose database procedures owned by `dutstar_admin_fn`; both actions are audited.
- Added private Vault file metadata and owner-checked R2 routes for listing, uploading, metadata lookup, content download and deletion. Uploads require client-encrypted binary payloads, a 10 MiB limit, a live Vault session, private bucket access and customer RLS. No public URLs are issued.
- Added additive migrations `20261202140000_dutstar_vault_private_files_and_entitlement_admin.sql` and `20261202150000_dutstar_vault_email_branding_settings.sql`. Neither has been applied to any production database.
- Added Vault-session-gated advanced email/receipt appearance settings (sender display label, validated brand color, bounded footer and receipt content toggles). These are template preferences only and cannot alter sender domains or provider credentials.
- Added encrypted-at-rest browser push subscription registration/list/removal and a VAPID-authenticated empty-payload wake-up delivery test endpoint. Delivery requires `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY`, and `PUSH_VAPID_SUBJECT` Cloudflare secrets plus the existing encryption key. The endpoint is not yet wired to every notification-producing workflow; event-driven fan-out, retry/backoff and delivery telemetry remain outstanding.

### Admin customer, wallet and transaction mutation parity — 2026-12-02

- Added PATCH routes for customer account status, profile fields and account tier; wallet status/transfer/deposit/withdrawal controls; transaction status and transaction date.
- All routes require the relevant admin permission and the administrator's transaction PIN, validate fields and target IDs, and call one fixed-purpose SQL function under `dutstar_admin_write`. The function owner has column-scoped table privileges, explicit action/field whitelists and writes audit records. Self account-status changes are blocked.
- Added additive migration `20261202170000_dutstar_admin_customer_wallet_transaction_mutations.sql`; not applied to production.
- Fixed the push-subscription regression assertion that caused the latest CI failure.

### Admin finance and recovery parity — 2026-12-02

- Added Worker endpoints for pending internal-transfer processing, independent second-admin funding review, admin funding adjustment requests, transaction metadata correction and compensating reversal, customer transaction-PIN reset, and a Clerk password-recovery handoff.
- Internal transfer processing posts balanced wallet/clearing ledger entries only after account/wallet status, transfer permissions, restrictions and available balance checks. It is idempotently blocked from reposting existing ledger entries. This is the repository's internal/simulation ledger workflow, not settlement through an external bank rail.
- Funding adjustment requests are created pending review; the initiating administrator cannot approve their own request. Approval/rejection writes ledger entries only on approval and records an audit event.
- Completed/reversed transactions are immutable through metadata/status correction routes. A separate compensating reversal route mirrors original ledger entries and refuses reversal if it would make a wallet negative. No unsafe overwrite of posted amounts was added.
- Added server-side FX preview and confirmation for legacy non-USD wallet conversion to USD, including atomic batches of up to 25 wallets. Preview requires a live exchange-rate quote, positive balance, active customer/wallet, no pending transactions or active restrictions. Confirmation re-fetches the rate, checks quoted balances/rates, requires admin PIN and posts balanced source/target currency clearing entries. Source wallets are left open with zero ledger balance.
- Admin PIN reset clears the stored hash and lockout counters. Admin password reset is a Clerk handoff: verified primary email required, recovery-required metadata is set and active sessions are revoked. No administrator-generated or directly assigned customer password is used.
- Added migrations `20261202180000_dutstar_admin_finance_and_recovery_workflows.sql` and `20261202190000_dutstar_admin_finance_function_cleanup.sql`. The latter replaces the draft finance function with a single clean definition; reversal retries are idempotent. Source-level regression coverage includes route guards, finance actions, and clean function branch counts. Migrations remain unapplied; current-head CI run 900 passed, while database migration execution and integration validation remain pending.

### Not yet complete or verified
- The branch's additive Supabase migrations have **not** been applied to the production database.
- Earlier Wrangler dry-runs and security regression suites passed at their recorded commits. Current-head CI run 902 completed successfully. The Supabase Preview check was skipped because this PR branch is not associated with a Supabase preview branch; database migration execution and integration validation remain pending. This confirms CI status only; it does not replace database integration, financial workflow, or production acceptance testing.
- Remaining customer/admin parity: admin transaction internal-processing and correction workflows; wallet currency migration and funding adjustment/review; customer transaction-PIN reset and account password-reset handoff; customer account/profile fields not included in this slice; notification event fan-out/retries and delivery telemetry; remaining Vault receipt/private-file lifecycle and support attachment/staff workflows; personal-finance and loan operations. Some external/international payout routes remain intentionally disabled rather than re-enabled.
- No Worker deployment, DNS change, production data write, or encryption-key change has been performed.


## Delivery sequence

### Phase A — Read-only customer experience
1. Deploy frontend and Worker assets together to a non-production preview.
2. Complete Clerk session and customer-linking tests.
3. Connect the frontend dashboard, profile, wallets and transaction history to the existing read-only API.
4. Test customer A/B isolation, missing profiles, restricted accounts, empty ledgers, currency filters and error handling.
5. Confirm no secrets or personal data appear in browser bundles or logs.

### Phase B — Simulation-only customer workflows
1. Port transaction PIN and OTP recovery.
2. Port internal transfer requests and ledger posting as simulation-only operations.
3. Enforce atomic balanced ledger entries, integer minor-unit arithmetic, idempotency, sufficient funds, limits, reversals and audit records.
4. Port notifications, support and personal finance features.
5. Add contract, integration, concurrency and authorization tests.

### Phase C — Private Vault and administration
1. Port Vault sessions, entitlements, passcode reset and encrypted data handling.
2. Migrate private objects to R2 with strict owner checks.
3. Port Paystack subscription checkout/webhooks with signature verification and replay protection.
4. Port admin routes with explicit DUTSTAR roles, MFA, least privilege, dual-control approvals and immutable audit trails.
5. Test all sensitive actions with dedicated customer/admin accounts.

### Phase D — Release readiness
1. Verify backup and restore, encryption compatibility, data reconciliation and rollback.
2. Run full test suite, security review, browser tests, load/concurrency tests and production-host smoke tests.
3. Verify monitoring, alerts, incident response and support readiness.
4. Perform controlled traffic cutover only after sign-off. Keep GLOBUS production intact through the agreed observation window.

## Non-negotiable safeguards

- Do not merge this draft PR or change production traffic solely because CI passes.
- Do not point the application at D1 as a substitute for its PostgreSQL database.
- Do not modify existing GLOBUS customer records, credentials, encryption keys, DNS, or production services as part of this staged work.
- Do not expose database, Clerk, encryption, email, or payment secrets in source or frontend variables.
- Do not enable live deposits, withdrawals, custody, or interbank settlement based on a simulation ledger or Paystack subscription checkout.
- Do not broaden RLS policies or grant customer write permissions until the exact request-scoped authorization design and negative cross-customer tests pass.
- Do not treat the `app.clerk_user_id` transaction setting as a cryptographic identity proof. It must only be set by the trusted Worker after Clerk JWT verification; never accept it from a client parameter or expose arbitrary SQL execution.
- Preserve the legacy GLOBUS service and provide a tested rollback path until DUTSTAR passes acceptance.

## Current release decision

The latest branch build workflow (run 902) passes. The Supabase Preview check is skipped because no preview branch is linked. Feature parity and database integration remain incomplete. DUTSTAR is a staged read-only customer-data experience, not a complete replacement for GLOBUS and not a live-money banking platform. Production cutover remains blocked until the phases and gates above are completed.
