# DUTSTAR remaining GLOBUS parity audit

Date: 2026-11-28
Target: `https://www.bank.dutstar.online`
Branch: `feature/dutstar-globus-parity`

## Verified baseline

- Layout/viewport branch CI run `46157156470`: success.
- DUTSTAR verification run `46157156503`: success.
- These runs validate the current branch workflow; they do not prove every authenticated customer/admin journey works in production.
- The GLOBUS frontend contains existing page components for the admin workspace, support inbox, private Vault, transfer inquiry, notifications, settings and personal finance. The destination must connect each component to Worker routes and contract-compatible persistence.
- The Cloudflare Worker currently dispatches customer dashboard/profile/wallet/transactions, transaction PIN, Vault status/session/recovery/Paystack subscription, receipt preferences, exchange rates, notifications/preferences, support conversation list/create and personal finance records/accounts/loan applications.
- The Worker deliberately rejects all other `/api/bank/admin/*` routes with `ADMIN_API_NOT_MIGRATED` after checking the allowlisted Clerk identity. This is fail-closed behavior and must not be removed until individual admin handlers are implemented.

## Exact remaining backend gaps identified

| Feature | Source GLOBUS behavior | DUTSTAR Worker state | Required work |
|---|---|---|---|
| Admin operations | 45 route declarations in `bankAdmin.ts`: summary, users, accounts, ledger, transactions, funding, restrictions, settings, audit, support configuration, Vault access, sensitive account controls | Only `GET /api/bank/admin/access`; other admin paths fail closed | Port handlers individually; use server-verified admin email/role; enforce per-action permission, reason, re-authentication and immutable audit |
| Saved payment methods | List/create/soft-delete; bank account numbers encrypted; max 10; active Vault entitlement required | No Worker handlers | Port list and soft-delete first; implement create only after encryption key, format validation, Vault entitlement and DB grants are verified |
| Customer ID lookup | Rate-limited lookup returns account email to support sign-in | No Worker handler | Do not copy email-enumeration behavior as-is; redesign with privacy-preserving masked response or verified recovery flow |
| Private Vault data | Encrypted private notes, transaction notes, wallet controls, receipt/transfer alert preferences and private files | Status, session, passcode recovery and Paystack subscription exist; data/file feature coverage incomplete | Port each data endpoint with active Vault session and owner-scoped RLS; use private R2 signed access and file validation |
| Push delivery | Push config/preferences/subscription lifecycle and provider integration | Notification list/read/clear and in-app preferences exist; push subscription/delivery not fully ported | Port subscription ownership, provider credentials, unlink, event dispatch, retry and delivery observability |
| Support operations | Customer conversations/messages/read state plus admin inbox and support configuration | Customer conversation list/create exist; admin support routes are blocked | Port message history/reply/read state and admin inbox with strict role checks and category access |
| Transfers | Inquiry pages and request flows, transaction PIN, limits and ledger | Some transaction/PIN/inquiry features exist in source but not all Worker dispatches | Keep as simulated requests only until atomic ledger, idempotency, concurrency, reversal and negative tests pass |
| Finance workspace | Overview, reports, accounts, records, loan requests | Records/accounts/loan-application base routes exist | Verify report/overview/loan update and withdrawal routes and reconcile all client hooks with Worker response shapes |
| Private files | Proof/identity/private attachments | R2 binding exists, but route-level owner checks and signed access need completion | Implement private R2 route lifecycle with strict MIME/signature/size limits, short TTL, retention and delete policy |

## Security and infrastructure blocker

The attempt to inspect the target Supabase project's table grants and RLS policies through the connected Supabase tool returned a permission-denied response. No SQL or database mutation was executed. Because saved-payment-method and Vault routes handle sensitive account details, they must not be enabled based on guessed grants or policies. The project owner must restore the connected Supabase tool's database read/write authorization for the GLOBUS BANK project before database-backed feature migrations can be safely applied and verified.

## Acceptance requirements

1. Each API route has a matching OpenAPI schema and generated client operation.
2. Every customer route verifies Clerk JWT and uses only the verified subject for ownership.
3. Every admin route independently verifies allowlisted admin identity server-side; browser role claims are never trusted.
4. All customer-owned rows have restrictive RLS/policies and least-privilege grants for `dutstar_api`.
5. Sensitive bank details are encrypted at rest; never log or return full account/card numbers.
6. Vault data routes require a valid, unexpired Vault session and active entitlement.
7. File access uses private R2 only, with short-lived signed access and owner verification.
8. Transfer requests remain simulation-only; no wallet credits, external settlement or live money movement is introduced.
9. Run Worker unit/contract tests, cross-customer isolation tests, negative admin tests, preview browser tests and mobile viewport regression tests.
10. Merge/deploy only after all tests pass and the database policies have been verified.

## Latest implementation update (2026-11-28)

- Fixed a customer entitlement-state mismatch in the Worker profile/dashboard payload. The previous implementation always returned `vaultAccessActive: false` and `vaultAccessSource: "none"`, even when the customer had a valid active admin entitlement or unexpired Paystack Vault subscription.
- The customer profile query now checks only the signed-in customer's unexpired admin entitlement, and both `GET /api/bank/me` and `GET /api/bank/dashboard` return the correct access state/source. It does not grant or modify entitlements.
- Commit: `2d05ef8616ce313681e1b025413d6038f20937a3`.
- Supabase metadata inspection confirms the six reviewed sensitive tables have no `dutstar_api` grants except SELECT on `bank_vault_admin_entitlements`. No public/authenticated grants or policies were added by this work. Saved payment methods, push subscriptions, Vault notes, identity documents and international transfer requests remain blocked pending route implementation, encryption design and least-privilege policy validation.
- This update is branch-only; no production deployment has occurred.

## Additional implementation update (2026-11-28)

- Fixed incorrectly double-escaped digit/date patterns in Personal Finance savings/investment account create/update validation and Paystack subscription plan amount validation.
- Before this fix, valid numeric values and ISO dates could be rejected because the regular expressions matched a literal backslash followed by `d`, rather than digits.
- Commit: `ab3d06a4378a59d5c582e43682dcff8ea7c9afd3`.
- CI run `46159381800` and DUTSTAR verification run `46159381798` were triggered for this commit. Results must pass before release.
- This correction does not enable transfers, deposits, withdrawals or any live-money movement.

## Personal Finance parity update (2026-11-28)

- Added authenticated `GET /api/bank/personal-finance/overview?period=month|quarter|year`.
- The endpoint mirrors the source Personal Finance store: currency summaries, period expense trend, expense categories and six most recent expenses.
- Every query is scoped to the verified Clerk subject and runs in a read-only transaction under `dutstar_api`; period selection is allowlisted and SQL grouping expressions are selected from fixed server-side strings.
- Corrected the expense category grouping so blank/null categories aggregate consistently as `Uncategorized`.
- Commits: `00400540c6f89771468c28bd1b5625554762f734`, `24ae1bd38dc79a8171b35d9ec5e0307da0ebe1ce`.
- The overview endpoint and these latest Worker commits still require a successful Worker typecheck/dry-run and authenticated customer contract tests. No production deployment has occurred.

## Finance validation hardening (2026-11-28)

- Added signed-64-bit minor-unit bounds to Personal Finance account and record writes to match PostgreSQL bigint storage and prevent valid-looking oversized values from failing as generic database errors.
- Kept zero allowed for current values and expense amounts where source rules allow it; target amounts remain strictly positive.
- Restored explicit support for clearing a nullable savings target in Personal Finance record updates.
- Commit: `7060708ddf535403cfa01b740ae701cd9c7080dd` and `c54e7ebbb9ecc4c6e48a9c4655cc48eca1335320`.
- These changes are branch-only and await latest-commit CI/Worker dry-run and authenticated contract tests.

## Release status

This branch is not full feature parity and is not production-deployed. The admin fail-closed guard remains intentionally active. No production customer records, wallet balances, GLOBUS production service, DNS or secrets were changed by this audit.

## Loan amount validation hardening (2026-11-28)

- Personal Finance loan-application creation now uses the shared signed-64-bit minor-unit validator (`isValidMinorAmount(amount, false)`) instead of checking only digit count and positivity.
- This prevents values above PostgreSQL `bigint` maximum from reaching the insert and returning a generic database failure.
- Commit: `765d4a310d7d343ce868d5b11da634db6c043341`.
- Validation is pending on the updated branch head. This is branch-only; no production deployment or customer-data change occurred.

## Saved payment method partial port (2026-11-28)

- Added `GET /api/bank/saved-payment-methods` with verified Clerk subject ownership, a 20-row cap, and a projection limited to masked metadata. The encrypted account-number column is deliberately not selected or returned.
- Added `DELETE /api/bank/saved-payment-methods/:id` as an owner-scoped soft delete; a customer cannot delete another customer's method by supplying its ID.
- Creation remains disabled: it requires a verified encryption-key lifecycle, active Vault entitlement checks, a strict 10-method transaction cap, and confirmed database grants/RLS policies.
- The current `dutstar_api` role and table policies still need to be verified for `bank_saved_payment_methods`. These handlers catch database authorization failures and return 503; they must not be described as production-ready until policy/grant and cross-customer tests pass.
- Commit: `08c8905e6553e48786d7e1f1d720846f66e2aae9`.
- No migration was applied and no production deployment occurred.

## Saved payment method route matcher correction (2026-11-28)

- Current-head verification identified an over-escaped regular expression in the DELETE route matcher, causing the Cloudflare Worker dry-run bundle to fail.
- Corrected the matcher to `/^\\/api\\/bank\\/saved-payment-methods\\/([0-9a-f-]{36})$/i` in source form (single escaped slash separators).
- Commit: `1c25dde651b06e1546b5bfcf160f7ed49b6829df`.
- The rerun on this commit is pending; do not treat the fix as verified until CI and Worker dry-run pass.

## Supabase access audit (2026-11-28)

- Supabase security advisor reports 10 public tables with RLS enabled and no policies, including `bank_saved_payment_methods`, `bank_admin_settings`, `bank_audit_logs`, `bank_push_subscriptions`, and `bank_vault_transaction_notes`.
- `bank_saved_payment_methods` has RLS enabled, no policies, and no direct table grants to `dutstar_api`; the role therefore cannot execute the new Worker SELECT/UPDATE queries. These endpoints fail closed with 503 until the database access model is deliberately redesigned and tested.
- Existing Worker transaction helpers use `SET LOCAL ROLE dutstar_api` plus `set_config('app.clerk_user_id', ...)`. A policy trusting only that caller-settable GUC is not a sufficient trust boundary against compromise of the API role. Do not create such a policy or broadly grant table access as a quick fix.
- Required next step: establish a non-spoofable, least-privilege DB authorization boundary (e.g. a dedicated narrowly scoped DB role/connection credential and carefully scoped SQL privileges/policies), then test cross-customer isolation under the actual Worker role. No database changes were made.


## Database authorization milestone — live metadata review (2026-11-28)

A fresh read-only metadata review was completed against the connected DUTSTAR Supabase project. This supersedes the earlier audit note that said database metadata access was unavailable.

### Confirmed facts

- `dutstar_api` is `NOLOGIN`, `NOBYPASSRLS`, and `NOINHERIT`; it is not itself a database login.
- The `postgres` role has membership in `dutstar_api` (including an admin-option membership), and `postgres` has `BYPASSRLS`. The Worker connects through the Hyperdrive connection and then executes `SET LOCAL ROLE dutstar_api`.
- `pgcrypto` is installed in the `extensions` schema.
- Existing customer RLS policies on `bank_users`, `bank_wallets`, `bank_transactions`, and `bank_vault_admin_entitlements` rely on the caller-settable `app.clerk_user_id` GUC. That GUC is set by Worker code after Clerk JWT verification, but PostgreSQL itself cannot distinguish that value from one supplied by another SQL statement running as `dutstar_api`. It is therefore not a cryptographically authenticated identity boundary if an attacker gains arbitrary SQL execution under that role.
- `bank_saved_payment_methods` has RLS enabled but zero policies and no `dutstar_api` table grants; the read/delete endpoints cannot work yet and fail closed.
- The inspected `bank_users`, `bank_wallets`, `bank_transactions`, and `bank_saved_payment_methods` tables show broad table grants to the Supabase `anon` and `authenticated` roles. Current RLS policy coverage remains narrow and does not grant those roles row access on the reviewed tables. These broad grants are unnecessary for the Worker-only database path and increase the risk of accidental exposure if permissive policies are later added.
- The earlier finding of 10 public tables with RLS enabled but no policies remains a release blocker for any new feature requiring access to those tables.

### Safe design direction (not yet applied)

Use a signed, short-lived Worker-to-Postgres identity context instead of trusting `app.clerk_user_id` alone:

1. The Worker continues verifying Clerk JWTs (issuer, authorized party, signature, expiry and subject).
2. Worker creates a canonical identity envelope containing the verified Clerk subject, issue time, expiry, and a unique request nonce, then signs it with an HMAC key held only as a Cloudflare Worker secret.
3. A narrowly scoped PostgreSQL verifier validates the signature using a separately protected database-side secret, rejects expired/replayed envelopes, and exposes the verified subject to RLS. The verifier must not accept an unsigned user ID or let `dutstar_api` read the signing key.
4. RLS policies are migrated only after the Worker secret and DB verifier are provisioned in a coordinated, rollback-safe sequence. Existing customer endpoints must not be switched to the signed context until both sides are ready.
5. Remove unnecessary `anon`/`authenticated` table grants from reviewed banking tables after confirming no browser/Data API client depends on them. Grant `dutstar_api` only the exact table/column operations required by each route.
6. Add positive and negative tests using the real Worker DB role: same-customer read/write succeeds; forged GUC, missing/expired signature, replay, and cross-customer SELECT/UPDATE/DELETE all fail. Also verify anonymous/authenticated Data API access remains denied.

### Current status

- This milestone is an authorization design and metadata audit only. No database DDL, grants, policies, secret values, customer data, Worker bindings, or production deployment were changed.
- Do not apply a policy that trusts only `current_setting('app.clerk_user_id')`, and do not grant broad table access to make the saved-payment routes return 200.
- Keep PR #35 draft and unmerged. Saved payment methods, admin operations, Vault private data and other sensitive routes remain blocked until the signed-context boundary and cross-customer isolation tests are implemented and verified.


## Signed database identity implementation staging (2026-11-28)

- Added Worker-side HMAC signing for a 90-second identity envelope derived only from the already-verified Clerk subject. The token is passed in transaction-local `app.dutstar_identity_token` only when the Worker secret `DB_IDENTITY_HMAC_SECRET` is configured.
- Existing `app.clerk_user_id` setup remains temporarily for compatibility with the current RLS policies. The new token setting is inert until the matching database verifier/policies are installed; do not mistake this staged code for completed enforcement.
- Added a reviewed SQL draft at `supabase/drafts/20261128_signed_worker_identity_rls_draft.sql`. It creates a private verifier, replaces the reviewed customer ownership policies to call the verifier, and grants only masked saved-payment metadata SELECT plus soft-delete `deleted_at` UPDATE (no INSERT and no encrypted account-number access).
- Commits: Worker signer `18b272af65704ab6573edecbd3c5be1b5acef93e`; base64url correction `c056ba8b999988c3a7486f58afc69f7d60313254`; SQL draft `5cb9083c609f26741abddf88dbdc8bee62b04984`.
- The SQL is deliberately under `supabase/drafts`, not the executable migrations directory. It has NOT been applied.
- The same high-entropy secret must be provisioned independently as a Cloudflare Worker secret and as a private DB-side secret before enabling the verifier. No secret was generated, transmitted, stored, or configured in this staging step.
- Required before activation: validate the SQL against a disposable Supabase branch, add tests for valid/invalid/expired/tampered signatures and cross-customer isolation, confirm the production DB connection role/privileges, provision the paired secret securely, then apply the migration and deploy in a coordinated release. Production remains unchanged.
