# DUTSTAR Admin API Migration Plan

Status: design and inventory only. This document does not enable admin data routes or change production.

## Security boundary

The Cloudflare Worker remains the only public banking API. `GET /api/bank/admin/access` is the only implemented admin data-plane route. All other `/api/bank/admin/*` requests remain authenticated and allowlist-checked, then fail closed with `503 ADMIN_API_NOT_MIGRATED`.

Admin identity must use the Worker's verified Clerk JWT plus a server-side Clerk lookup of the user's primary email address. The primary email must be verified and normalized before matching `DUTSTAR_ADMIN_EMAILS`. Do not accept browser-supplied roles, email addresses, public metadata, or a user ID supplied as an authorization claim. The older Express implementation also allowed a configured Clerk user-ID list; do not copy that alternate path into the Worker without a separately reviewed migration decision.

## Route inventory and release classification

The OpenAPI contract and legacy `artifacts/api-server/src/routes/bankAdmin.ts` expose the following route families. This is an inventory, not approval to enable them.

| Route family | Intended operation | Classification | Initial release gate |
|---|---|---|---|
| `/summary` | Cross-customer operational totals and recent actions | Read-only, highly sensitive | Dedicated admin read role, bounded aggregates, PII minimization, audit access log |
| `/accounts`, `/wallets/{id}` | Wallet/account listing and status | Read + mutation | Read endpoint first; status changes require step-up auth and audit |
| `/wallet-currency-migration` | Preview and conversion | Preview + financial mutation | Preview separately; conversion remains disabled |
| `/exchange-rates` | Rate listing/update | Read + configuration mutation | Read separately; update requires approval and audit |
| `/users`, `/users/{id}` | Member directory and detail | Read-only, highly sensitive | Minimized fields, pagination, search limits, admin read role |
| `/users/{id}/profile` | Edit customer profile | Customer-data mutation | Disabled pending step-up auth, field allowlist and audit |
| `/users/{id}/status`, `/access-controls` | Suspend/restrict/access changes | Security-sensitive mutation | Disabled pending step-up auth, reason, expiry and audit |
| `/users/{id}/account-tier`, `/vault-subscription` | Tier/subscription changes | Entitlement mutation | Disabled; provider-authoritative subscription state must not be overridden |
| `/users/{id}/transaction-pin/reset`, `password-reset` | Credential recovery | Critical security action | Disabled; dedicated identity-provider workflow and step-up auth |
| `/users/{id}/vault-access`, `/vault-access` | Grant/revoke/list Vault access | Entitlement mutation + read | Read separately; grants/revokes disabled pending controls and audit |
| `/users/{id}/funding`, `/transactions/{id}/funding-review` | Funding and review | Financial mutation | Disabled; no balance credit or settlement through admin shortcuts |
| `/transactions`, `/transactions/{id}`, `/status-history` | Transaction search/detail/history | Read-only, highly sensitive | Dedicated admin read role, strict paging and PII minimization |
| `/transactions/{id}/date`, `/status` | Edit transaction metadata/status | Ledger-affecting mutation | Disabled; immutable ledger and correction workflow required |
| `/transactions/{id}/process` | Process internal transfer | Financial mutation | Disabled; simulation-only until separately approved |
| `/ledger`, `/ledger-requests` | Ledger inspection and request review | Read + financial workflow | Read separately; request decisions disabled pending atomic posting controls |
| `/restrictions`, `/restrictions/{id}/remove` | Restriction search/create/remove | Read + security mutation | Read separately; writes require reason, expiry, step-up auth and audit |
| `/audit-logs` | Audit search | Read-only, highly sensitive | Append-only source, restricted fields, pagination and access audit |
| `/settings` | Read/update operational settings | Configuration read + mutation | Read separately; writes require schema allowlist, step-up auth and audit |
| `/support/conversations*` | Inbox, messages and replies | Read + communication mutation | Separate support permission, message rate limits, access/reply audit |
| `/test-transaction-alert-email` | Send test email | External side effect | Disabled until recipient restrictions, rate limits and explicit confirmation |

## Required architecture before enabling cross-customer reads

1. Keep the existing customer role `dutstar_api` non-login, non-BYPASSRLS and customer-scoped. Do not add cross-customer policies or broad grants to it.
2. Introduce a separate non-login, non-BYPASSRLS admin read role only after a reviewed SQL design. Grant only the exact tables, columns and operations needed by each read route.
3. Do not use a superuser, service-role key, BYPASSRLS, SECURITY DEFINER catch-all, arbitrary SQL endpoint, or client-selected role.
4. Bind admin queries to a short-lived server-generated admin identity context in the transaction. The database must verify that context cryptographically and must not trust a client-set GUC as proof of admin status.
5. Separate admin read and write transactions. Start with read-only transactions and read-only grants; do not share a generic helper that can silently switch to write mode.
6. Apply hard page-size limits, parameterized filters, query timeouts, response field allowlists and `Cache-Control: no-store` for sensitive responses.
7. Record admin actor, action, target, reason, request correlation ID and timestamp in an append-only audit record. Do not log credentials, secrets, full payment data or unnecessary PII.
8. Require recent MFA/step-up authentication for sensitive mutations. Add idempotency, concurrency protection and explicit reason capture where relevant.
9. Test unauthenticated, non-admin, unverified-primary-email, revoked-admin, malformed-token, cross-customer and privilege-escalation cases. Include database tests proving the customer role cannot read other customers and the admin read role cannot mutate.
10. Keep every unimplemented route returning a fail-closed error. Do not return mock success responses.

## First implementation slice

The first candidate is a small read-only admin summary, but it is not ready to implement until the database role, signed admin identity verifier, exact grants, audit-read policy and integration tests are reviewed together. The summary includes user counts, account status counts, transaction counts, ledger aggregates and recent audit actors/targets; these fields are sensitive and must not be exposed using the customer-scoped role.

A second slice can add paginated member/account/transaction read endpoints after the same isolation and response-minimization gates pass.

## Explicit non-goals

- No production migration or deployment.
- No change to Clerk, Supabase, Cloudflare secrets, DNS, customer records or balances.
- No enabling of deposits, withdrawals, external settlement, funding, balance corrections, transfer processing or customer deletion.
- No broadening of `dutstar_api` privileges.


## Live database inspection (read-only, 2026-11-29)

A read-only inspection of the linked DUTSTAR Supabase project confirmed:

- `dutstar_api` exists with `NOLOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, and `NOINHERIT`.
- No `dutstar_admin_read` role currently exists.
- The existing connection role `postgres` has `BYPASSRLS`; the Worker must continue to switch to an explicitly restricted role before querying customer data.
- The database role membership catalog currently permits the connection role to `SET ROLE dutstar_api`. This is not a reason to give the customer role broader grants.
- `dutstar_api` currently has SELECT on `bank_users`, `bank_transactions`, and `bank_ledger_entries`; SELECT and INSERT on `bank_wallets`. No admin-read grants were found.
- No `dutstar_api` grant was found on `bank_audit_logs`. The postgres role has broad table privileges there; these must not be inherited by the Worker request path.
- The inspected customer policies on `bank_users`, `bank_wallets`, and `bank_transactions` use the signed customer identity verifier. The live `bank_ledger_entries` policy still references the legacy `app.clerk_user_id` setting; the branch-only finance RLS migration that changes it has not been applied to production.

These observations are production read-only metadata only. No roles, grants, policies, rows, secrets or migrations were changed.

## Admin identity token design constraints (not yet implemented)

The customer identity token must never be accepted as an admin token. Before writing SQL or Worker code:

1. Use a distinct signing key for admin-read identity, provisioned independently in Cloudflare and Supabase Vault (for example, a dedicated `DB_ADMIN_READ_HMAC_SECRET` and Vault entry). Do not reuse the customer HMAC key.
2. Define a canonical, versioned payload with the verified Clerk subject, a fixed scope such as `dutstar:admin:read:v1`, issued-at and expiry timestamps, and a unique request identifier. Reject unknown versions, scopes, oversized payloads, future issue times, expired tokens and excessive token lifetimes.
3. Only mint this token after the Worker has verified the Clerk session and independently fetched the Clerk user's primary email from the Clerk Backend API, confirmed that exact primary email is verified, and matched it against the server-side normalized admin allowlist. Never rely on JWT email claims or client metadata.
4. The SQL verifier must use a fixed Vault secret name, constant-time signature comparison where supported, strict parsing and fail-closed exception handling. The function owner, search path, execute grants and schema access must be explicitly constrained.
5. The new role must be `NOLOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, `NOINHERIT`; it must not own application tables or be a member of any privileged role. It should receive only the minimum SELECT grants and RLS policies needed for the first summary endpoint.
6. Admin RLS policies must be explicitly scoped to the new admin role and require the signed admin-read verifier. Customer policies remain unchanged and continue to use the customer verifier.
7. The Worker helper must execute `BEGIN READ ONLY`, `SET LOCAL ROLE dutstar_admin_read`, set only the transaction-local signed admin token, run parameterized SELECT statements, then commit/rollback and close the client. It must not call the customer write helper or allow arbitrary SQL.
8. Add negative tests proving a customer token cannot satisfy the admin verifier, an admin token cannot satisfy the customer verifier, a forged GUC cannot authorize access, and the admin role cannot INSERT/UPDATE/DELETE/TRUNCATE or read ungranted columns/tables.

### Important connection-role caveat

The current Hyperdrive connection uses a role with broad database capabilities, while application queries are constrained by `SET LOCAL ROLE dutstar_api`. A future admin helper must explicitly set the separate restricted role inside a read-only transaction before any query. Never run admin SQL as the connection role. Do not grant membership or alter role attributes until a migration review proves the exact effective privileges, ownership and RLS behavior in a non-production environment.


## Admin UI-to-API migration map

The production-facing admin workspace in `artifacts/globus-bank/src/pages/admin-workspace.tsx` exposes these navigation areas:

| UI area | Data/API client operations identified | Migration priority |
|---|---|---|
| Overview | `useGetAdminSummary` | First read-only slice, only after separate admin DB role is proven |
| Members + member detail | `useListAdminUsers`, `useGetAdminUserDetail` | Read-only, paginated, minimized PII |
| Vault access | `AdminVaultAccessPage` and admin Vault access hooks | Read first; grant/revoke are entitlement mutations and stay disabled |
| Support inbox/config | `AdminSupportInbox`, support configuration hooks | Separate support permission; no implicit super-admin access |
| Accounts + wallet controls | `useListAdminAccounts`, wallet status and currency migration hooks | Read first; status and conversion writes disabled |
| Transactions | `useListAdminTransactions`, `useGetAdminTransactionDetail`, `useListAdminTransactionStatusHistory` | Read-only, strict filters/paging; date/status/correction/process writes disabled |
| Funding | `useCreateAdminFunding`, `useReviewAdminFunding` | Disabled; financial mutation |
| Restrictions | `useListAdminRestrictions`, create/remove hooks | Read first; create/remove require step-up, reason, expiry and audit |
| Audit trail | `useListAdminAuditLogs` | Read-only with append-only source and access audit |
| Settings | `useGetAdminSettings`, `useUpdateAdminSettings` | Read first; updates require schema allowlist, step-up and audit |

The UI also references the explicit test-email action and user-scoped routes for password reset, PIN reset, profile, status, access controls, account tier and Vault subscription. These remain fail-closed until each operation has its own security design.

### API-client parity requirements

- Treat the generated API client/OpenAPI contract as the source of request and response schemas; do not handcraft permissive payloads in the Worker.
- Build a route-by-route parity checklist from the generated client operations, including HTTP method, path parameters, query parameters, body schema, response schema, authorization scope, audit event and feature-flag state.
- Ensure every admin UI query is disabled or displays a clear unavailable state while its backend route returns `503 ADMIN_API_NOT_MIGRATED`. Do not fabricate empty successful datasets to make the UI appear functional.
- Avoid fetching admin data until `/api/bank/admin/access` returns `allowed: true`; clear cached admin query data immediately when access is denied, errors, or the session changes.
- Split read-only endpoints from mutations in the client and server. The first rollout should enable only the summary read route; other panels remain visibly unavailable until their routes are implemented and tested.
- Add contract tests that compare each implemented Worker route to the generated OpenAPI operation and verify that every unimplemented admin route remains fail-closed.

### First read-only summary: field minimization

The legacy summary implementation reads global counts, pending operation counts, ledger totals by currency and the eight most recent audit actions, then joins actor/target customer records to return names and email addresses. Do not port this response wholesale. The first Worker summary should omit actor/target emails and unnecessary names, return only bounded aggregate counts and minimal audit metadata, and avoid raw ledger amounts unless an explicit operational need and separate permission are approved. Its query plan must use a dedicated read-only admin role and bounded indexes/aggregates, not the customer role or the Hyperdrive connection role.

## Signed-token verifier implementation review (read-only, 2026-11-29)

A source review of the existing customer signer and SQL verifier found constraints that must be addressed before introducing the separate admin token:

- The customer token currently contains only `sub`, `iat`, and `exp`. It is a customer-scoped envelope and must not be reused or treated as an admin credential.
- The current SQL verifier compares HMAC byte strings with the SQL `<>` operator. The implementation does not establish a constant-time comparison guarantee. Do not copy this comparison into the admin verifier or describe it as constant-time.
- The current customer payload has no explicit token version, audience/scope, or request identifier. The admin verifier must require a distinct versioned payload with exactly the documented fields, a fixed admin-read scope, short expiry, bounded clock skew, and a unique request ID.
- The Worker currently exposes `DB_IDENTITY_HMAC_SECRET` only. No admin signing binding is present in the Worker Env interface, and no admin Vault secret was provisioned or verified during this review.
- The customer database helper opens a read-only or write transaction and switches to `dutstar_api`; it must not be adapted for admin reads by changing a role string or adding a caller-controlled role parameter.

### Required next implementation gates

1. Decide and document a supported constant-time MAC verification strategy for PostgreSQL in this environment, then test it. If that cannot be demonstrated, use a narrowly scoped trusted verification boundary rather than claiming timing safety.
2. Add a distinct Worker binding and Vault secret only through the approved secret-provisioning process; never include secret values in migrations, source, logs, or CI output.
3. Build an admin signer that emits only the fixed versioned read scope after the existing verified Clerk primary-email allowlist gate succeeds.
4. Create the restricted role with no table privileges first. Validate its effective attributes and role memberships in an isolated database before granting any read access.
5. Add one minimal summary query only after the verifier, role, RLS policy, exact column/table grants, read-only transaction helper, and negative isolation tests are reviewed together.

No code, secrets, database objects, or production configuration were changed by this source review.

## Isolated admin verifier dependency check (read-only, 2026-11-29)

A read-only inspection of the connected DUTSTAR database found `pgcrypto` 1.3 installed in the `extensions` schema. The `pgsodium` extension and a libsodium HMAC verification function were not present in the inspected catalog.

Consequences:
- Do not write an admin verifier that assumes `pgsodium.crypto_auth_hmacsha256_verify` is available.
- The existing `pgcrypto.hmac` plus SQL byte-string equality is not accepted as proof of constant-time MAC verification.
- Do not enable admin data access or add an admin signing secret until a supported constant-time verification mechanism is selected, provisioned, and tested in an isolated environment.
- Extension installation or production database changes are outside this read-only check and have not been attempted.

This check made no schema, extension, role, grant, policy, secret, or data changes.

## Verifier strategy decision: avoid database MAC verification for the first summary (design only, 2026-11-29)

Given the production extension inventory, do not introduce a custom SQL constant-time HMAC verifier or assume an unavailable cryptographic extension. For the first admin summary only, prefer a narrower database capability boundary that removes the need to pass an admin identity token into SQL:

1. The Worker must complete Clerk session verification and the existing verified-primary-email allowlist check before opening the admin database operation. The allowlist remains server-side; never accept an admin flag or email supplied by the browser.
2. Use a dedicated `dutstar_admin_read` role with `NOLOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, and `NOINHERIT`. The Worker may switch to it only inside a transaction. It must not reuse `dutstar_api` or leave the Hyperdrive connection role active for queries.
3. Grant that role only `EXECUTE` on one reviewed, fixed-purpose `SECURITY DEFINER` summary function. Do not grant direct table access. The function owner must be a separate non-login, non-superuser, non-bypass role; use a fixed safe `search_path`, schema-qualified references, no dynamic SQL, bounded aggregates, and a minimal response with no customer emails or raw ledger detail.
4. The function must not accept caller-selected table names, SQL fragments, filters that broaden access, role names, or arbitrary customer identifiers. Enforce strict time/range bounds internally.
5. Test in an isolated database that the role cannot select from underlying tables, cannot execute unrelated functions, cannot mutate data, cannot assume other roles, and can invoke only the approved summary function. Test unauthenticated and non-allowlisted requests at the Worker boundary.
6. Do not treat this as a general replacement for customer RLS or an admin identity verifier. It is a deliberately narrow capability for one aggregate read route. Every additional admin read or mutation requires a separate design and explicit grant review.

This approach shifts the first summary's authorization boundary to the already-authenticated Worker plus a database role with one narrowly scoped callable capability. It is acceptable only if the Hyperdrive connection's role switching and grants are verified in isolation and the Worker cannot expose arbitrary SQL. No SQL function, role, grant, Worker route, or production setting was created or changed by this design decision.
