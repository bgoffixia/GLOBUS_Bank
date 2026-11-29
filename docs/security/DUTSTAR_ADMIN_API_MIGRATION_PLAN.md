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
