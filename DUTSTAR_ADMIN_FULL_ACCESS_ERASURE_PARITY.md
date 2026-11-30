# DUTSTAR administrator, customer-control and erasure parity

## Purpose

Port the GLOBUS Bank administrative feature set to the Cloudflare Worker without weakening the Supabase tenant boundary or changing customer balances. Production origin remains `https://www.bank.dutstar.online`.

This work is intentionally isolated on `feat/dutstar-admin-full-access-controls`. It does not deploy or run destructive operations.

## Scope inventory from the legacy GLOBUS admin router

The existing legacy router and generated API contracts cover:

- Admin identity/access, summary, audit logs, settings, members, accounts, transactions, ledger and restrictions.
- Customer profile and account status changes; customer access-control flags; account-tier assignment; password and transaction-PIN recovery; Vault subscription and time-bounded Vault entitlements.
- Restriction creation and removal, wallet status controls, funding review, internal transfer processing, transaction status/date corrections, exchange-rate/settings updates.
- Support inbox, conversation/message reads, replies and read-state changes.
- Customer personal-data erasure with private object cleanup, customer session revocation, Clerk identity deletion, and retention of financial ledger/transaction records where required.

The Cloudflare Worker currently has only a subset of the read routes and admin credit issuance. Every unported route must remain fail-closed; role permissions alone do not make an unimplemented route available.

## Role matrix

The Worker role map is expanded with granular permission identifiers:

| Role | Intended scope |
|---|---|
| `super_administrator` | Full admin surface, including role/security administration and erasure request/approval scopes |
| `operations_administrator` | Customer/account operations, restrictions and support |
| `finance_administrator` | Account/transaction review and approved funding workflows |
| `customer_support_administrator` | Customer lookup and support case handling; no financial mutation |
| `security_administrator` | Audit/security/restriction controls and erasure request initiation |
| `vault_administrator` | Customer/Vault access review and entitlement controls |

The permission identifiers are authorization vocabulary, not a claim that all matching routes have been ported. Each route must independently enforce its specific permission server-side. Do not infer write permission from a read permission.

## Required Worker route port

Port each legacy operation as a dedicated Worker handler with a generated API contract and one narrowly scoped database function/capability:

1. `GET /api/bank/admin/users`, `GET /users/:id`, accounts, transactions, ledger, support, Vault access, settings, audit and restrictions.
2. `POST /api/bank/admin/restrictions` and `POST /restrictions/:id/remove`.
3. `PATCH /api/bank/admin/users/:id/status`, `PATCH /access-controls`, profile, tier, password/PIN recovery and Vault entitlement routes.
4. Funding review, transaction processing/status/date correction, wallet status, exchange-rate/settings writes and support reply/read-state routes.
5. Erasure request/approval/status routes described below.

Never expose a generic SQL endpoint, accept a client-selected database role, use the customer-scoped `dutstar_api` role for cross-customer access, or run Worker admin SQL as the Hyperdrive connection role. Use short transactions, parameterized inputs, hard page limits, no-store responses and least-privilege DB capabilities. Sensitive writes require a verified Clerk session, verified primary-email allowlist, role-specific permission, recent step-up/MFA, explicit reason, idempotency and append-only audit.

## Customer access controls

The API and UI must support independently enforceable controls for account state, transfers, withdrawals, deposits, wallet freeze, support access, testing/sandbox access, account tier and Vault entitlements. Restrictions require a typed scope, target, reason, effective time, optional expiry, creator, remover and removal reason. Expired/scheduled/removed restrictions must be distinguished. Restrictions must be checked by the operation being gated, not only displayed in the UI.

A restriction write must lock the target row, validate the target and wallet relationship, reject conflicting or malformed scopes, persist the restriction and audit record atomically, and invalidate affected sessions/entitlements where appropriate. Removing a restriction must not silently reverse a separate account-level control.

## Permanent customer data erasure

The legacy implementation is a useful source of the deletion inventory, but must not be copied as an unrestricted one-shot DELETE. The DUTSTAR flow must be a staged, idempotent state machine:

- `requested`: authenticated customer request or authorized admin initiation; capture request reason and verified subject.
- `review_required`: check legal hold, open disputes/chargebacks, regulatory retention, unpaid obligations and financial-record dependencies.
- `approved`: independent authorized approver and recent step-up authentication; initiator cannot approve their own request.
- `scrubbing`: block new account activity, revoke Vault/device credentials, remove or anonymize eligible profile, support, notification, saved-payment and private-file data; record each cleanup result.
- `identity_revocation_pending`: revoke all Clerk sessions and delete the Clerk user; retry safely on provider failures.
- `completed`: tombstone the application identity and preserve only pseudonymous financial records required for statutory accounting, AML, fraud, tax, dispute or audit retention.
- `blocked`: retain data under a recorded legal hold with review date and reason.

Never delete ledger postings, financial transactions, reconciliation evidence, dispute evidence or statutory audit records solely to satisfy a profile-erasure request. Do not store secrets or unnecessary PII in erasure audit rows. Private object cleanup must be retryable and completion must not be reported until all required cleanup and identity-provider steps succeed.

## Frontend parity

Admin workspace navigation and action controls must be derived from `/api/bank/admin/access` permissions. Hide/disable unavailable actions, clear cached admin data on access loss/session change, require reason and confirmation for mutations, and show explicit pending/blocked/completed erasure states. Keep customer dashboard access separate from admin profile-completeness checks. Preserve GLOBUS API response contracts where the frontend depends on them, with DUTSTAR branding.

## Acceptance gates before merge/deploy

- Contract tests for every route, payload and response.
- Role matrix tests: each role allowed only its intended permission; unknown roles fail closed.
- Negative tests: anonymous, non-allowlisted, unverified-primary-email, expired/revoked Clerk session, forged identity token, customer-token-as-admin, cross-customer access and privilege escalation.
- Database tests proving `dutstar_api` remains customer-scoped and cannot read/write other customers; `dutstar_admin_read` cannot mutate; each admin write capability is function-specific and cannot read unrelated columns.
- Restriction enforcement tests for every gated operation, including expiry and scheduled activation.
- Erasure tests for self-approval denial, legal hold, open dispute, retained ledger, partial object cleanup, Clerk session failure, Clerk user deletion failure, retries and idempotent completion.
- Frontend mobile/desktop tests and API contract parity tests.
- CI/typecheck/build/Worker bundle verification and preview integration tests.

## Current implementation status

Implemented on this branch:
- Expanded granular permission identifiers for all six administrator roles.
- POST /api/bank/admin/erasure-requests records a reasoned request, rejects self-targeting and protects allowlisted administrator identities.
- GET /api/bank/admin/erasure-requests lists the most recent 100 requests for authorized erasure administrators.
- POST /api/bank/admin/erasure-requests/:id/approve requires database-enforced independent approval.
- POST /api/bank/admin/erasure-requests/:id/legal-hold applies or releases a reasoned legal hold for security administrators.
- A pending Supabase migration defines the private workflow table, audit entries, RLS policies (including a column-limited customer identifier lookup) and narrowly scoped function privileges.
- Added an admin-workspace Data Erasure page with request submission, queue review, independent approval, and reasoned legal-hold controls.
- Added `PATCH /api/bank/admin/users/:userId/access-controls`, matching the existing admin client route. It requires the customer-write permission, the acting administrator's six-digit transaction PIN, explicit confirmation, and a non-self target; successful changes write an audit entry.
- Added `POST /api/bank/admin/restrictions` and `POST /api/bank/admin/restrictions/:id/remove`. Both require `admin:restrictions:write`, an allowlisted Clerk administrator, a valid six-digit transaction PIN, and explicit confirmation. Create validates the customer, wallet ownership, restriction type and effective/expiry times; remove is rejected if already removed and only clears the exact wallet freeze it created when no other active freeze remains.
- The existing restrictions workspace now hides create/remove actions unless the server-issued admin access response contains `admin:restrictions:write`; the API client access type and legacy access response expose the same permission list.
- Added a fixed-purpose SECURITY DEFINER mutation function with column-level table grants and audit inserts; existing restrictions UI targets the Cloudflare Worker endpoints.
- Added a fixed-purpose Supabase function and narrow column-level grants for the three access flags. The existing one-step customer-delete UI action now routes to staged review instead.

Important limits:
- The migrations are committed but not applied to production. The restriction migration has not yet been applied to development because the linked development database is missing the `dutstar_admin_write` role; role provisioning and migration validation are still required before enabling these endpoints.
- Approval records authorization only; it does not scrub data, revoke Clerk sessions, delete a Clerk identity or mark a request completed.
- Production data, balances, Clerk identities, Cloudflare configuration and deployments have not been changed by this branch.
- Remaining legacy admin APIs, broader frontend role-aware controls, and the actual retryable erasure execution pipeline remain outstanding. Restriction creation/removal and the customer access-control mutation API are implemented on this branch but remain unavailable until their migrations are applied and verified.
- CI and DUTSTAR production-build verification are running for the latest restriction mutation API, tests, and migration updates. Do not merge or deploy as complete feature parity until the route, migration, role-matrix, legal-hold, cleanup-retry and frontend tests pass.
