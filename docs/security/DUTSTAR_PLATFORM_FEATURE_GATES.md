# DUTSTAR platform feature and access-gate audit

Audit date: 2026-11-29  
Production frontend: https://www.bank.dutstar.online  
API: Cloudflare Worker `dutstar-bank-api`  
Database: linked DUTSTAR Supabase production project

This document is an implementation tracker, not a banking licence, live-money certification, or promise that every feature in the legacy GLOBUS application is enabled.

## Verified production baseline

- Clerk JWTs are verified by the Worker; admin identity is checked against the verified primary email and the server-side `DUTSTAR_ADMIN_EMAILS` allowlist.
- Customer database requests use a short-lived Worker-generated HMAC identity token, transaction-local PostgreSQL context, and the non-login `dutstar_api` role.
- Admin summary, withdrawal queue, member directory, wallet directory, and transaction list use a separate non-login `dutstar_admin_read` capability and bounded SQL functions.
- Admin database roles are `NOLOGIN`, `NOSUPERUSER`, `NOBYPASSRLS`, and `NOINHERIT`. The admin read role has execute access to specific read functions, not direct table access.
- Customer dashboard, profile, wallet, transaction-history, receipt preferences, notifications, support, Personal Finance, and selected Vault endpoints exist in the Worker.
- Unsupported `/api/*` routes return `503 BANKING_API_NOT_READY`; unsupported admin routes return `503 ADMIN_API_NOT_MIGRATED`. These are intentional fail-closed responses, not successful operations.

## Feature matrix

| Area | Production status | Access and restriction gates |
|---|---|---|
| Sign-in and session | Enabled | Clerk verified JWT, issuer, expiry, authorized party |
| Signup/profile provisioning | Enabled for verified primary email | Customer row and wallets are provisioned idempotently; additional profile completion is separate |
| Customer dashboard | Read-only dashboard | Customer-scoped HMAC identity and RLS |
| Wallet list and balances | Read-only | Balances derived from ledger; pending and reserved items separated |
| Transaction history | Read-only | Customer participation filter; no customer transaction creation route in Worker |
| Customer transfers | Not enabled in Worker | No transfer or settlement route; do not expose simulated success as real settlement |
| Deposits/withdrawals | Not enabled as real-money operations | Existing queue is read-only; no provider-backed execution or settlement |
| Exchange rates | Read-only table endpoint | Quote/write and conversion must be separately validated |
| Notifications | Read/clear/read-state endpoints | Owner-scoped rows |
| Support | Customer general support routes | Category access is gated; admin inbox routes are not yet migrated to Worker |
| Personal Finance | Customer-owned records, accounts and loan-request workflow | Does not represent a bank credit facility or actual lending decision |
| Admin summary | Enabled read-only | Verified Clerk primary email allowlist |
| Admin member/accounts/transactions | Enabled read-only lists | Bounded pagination and separate admin read function |
| Admin withdrawal queue | Enabled read-only | Withdrawal rows only; no approve/reject action |
| Admin mutations | Not enabled in Worker | Fail closed; legacy Express routes are not the production authorization boundary |
| Admin roles | Allowlist currently maps to `super_administrator` | No configured support/operations/finance/vault/security role separation yet |
| Vault passcode | Initialization, unlock and lock endpoints | Four-digit passcode hash, failed-attempt lockout, customer-scoped session |
| Vault subscription | One-time Paystack initialize, verify and signed charge webhook | Amount and currency verified server-side; subscription activated only after verified payment |
| Vault recurring billing | Disabled | Do not enable until signed subscription/renewal events and cancellation management are verified |
| Vault device remembrance | Being corrected in this change | Secure HttpOnly cookie; session and entitlement revalidated on restore |
| Vault billing plan list | Being corrected in this change | Server-priced plans, read-only catalog policy |
| Vault notes, wallet controls, email preferences, private files | Not fully migrated to Worker | Legacy API/UI contracts exist; missing Worker routes must fail closed until owner-scoped grants, RLS and tests are ready |
| Saved payment methods | Read/soft-delete path exists in feature branch only; creation remains disabled | Encrypted account data must never be returned; do not enable creation without key lifecycle and ownership tests |
| Push delivery | Incomplete | Requires verified provider delivery and owner-scoped subscription storage |

## Mandatory access-control model

1. Customer requests use only the verified Clerk subject. Never accept a browser-supplied customer ID as the owner identity.
2. Every customer read/write uses the signed identity envelope and the non-login `dutstar_api` role. Keep transaction-local identity and role switching.
3. Customer RLS predicates must use the database-verified HMAC identity. Do not add policies that trust `app.clerk_user_id` alone.
4. Admin routes must verify the Clerk session, fetch the server-side Clerk user, require a verified primary email, and check the configured allowlist. Browser roles and metadata are never authorization inputs.
5. Admin reads use the separate restricted read role and bounded functions. Admin write routes require a separate role and reviewed transaction function; do not grant broad table access.
6. Financial actions require an active account, an eligible wallet, current restrictions, available balance, idempotency, transaction PIN/step-up authentication, and atomic balanced ledger postings.
7. Restriction checks happen server-side inside the same transaction immediately before a ledger mutation. Removing one restriction must not remove another. Frozen wallets may receive credits but cannot send or withdraw.
8. Vault private data requires both a valid Vault session and an active subscription/admin entitlement. Expiry must revoke access and Vault sessions.
9. Vault subscription state is provider-authoritative. Manual proof or administrator approval must not activate a paid subscription. One-time checkout remains the default; recurring is opt-in only after verified webhooks and cancellation management.
10. Audit records must capture actor, action, target, reason, correlation ID and time for privileged operations. Never log secrets, passcodes, tokens, or full payment details.

## Production security findings to remediate deliberately

- Supabase Security Advisor currently reports 9 public tables with RLS enabled but no policies. These remain fail-closed; do not add blanket policies to silence the linter.
- Review public `anon` and `authenticated` table grants table-by-table. RLS remains the row boundary, but broad grants should be removed only after confirming no supported Data API dependency.
- Performance Advisor reports unindexed foreign keys. Add indexes only after checking query plans and existing indexes.
- The legacy Express admin router contains many operations that are not implemented in the production Cloudflare Worker. Do not route production traffic back to legacy endpoints as a shortcut.
- The production Worker is not a licensed payment rail. Deposits, withdrawals, external transfers, provider settlement, and real-money conversion require an authorized provider, signed webhooks, reconciliation, limits, disputes/reversals, and market-specific compliance review.

## Release sequence

1. Restore Vault remembered-device session and plan-catalog reads with narrowly scoped RLS and tests.
2. Complete customer Vault read/write endpoints one table at a time: session gate, owner predicate, minimal columns, bounded payload, transaction PIN where appropriate, audit and cross-customer tests.
3. Migrate remaining safe customer read/write endpoints (push, notification preferences, support, identity document metadata, transfer inquiry) with signed-identity RLS and explicit column grants.
4. Implement granular admin roles and read permissions before adding admin write operations. Keep current allowlist administrators as super administrators until an explicit role assignment is approved.
5. Implement non-financial admin actions (support, profile corrections, restrictions) with step-up auth, reason, expiry and audit.
6. Implement financial operations only through atomic ledger functions and an approved provider. Never edit balances directly.
7. Run CI, typecheck, worker dry-run, security tests, mobile viewport tests, Dev RLS tests, production metadata checks, and post-deploy smoke tests for every slice.

## Explicitly not activated by this audit

- Real-money deposits, withdrawals, card charges, external transfers or settlement.
- Admin funding approvals, withdrawal approvals, balance edits, ledger corrections, currency conversion, wallet freezes, restriction creation/removal, or customer suspension.
- Manual Vault subscription approval or recurring Paystack billing.
- Blanket RLS policies or direct browser database access.

## Granular admin role gate implementation

The Cloudflare Worker now resolves roles only after Clerk JWT verification, a Clerk Backend API lookup, verified primary email confirmation, and membership in `DUTSTAR_ADMIN_EMAILS`. Optional `DUTSTAR_ADMIN_ROLE_MAP` is a server-side JSON object keyed by normalized allowlisted email. A malformed map fails closed. Browser-supplied roles, metadata, email, and request-body role claims are ignored.

Current permission matrix:
- `super_administrator`: existing read-only overview, customer, account, and transaction lists.
- `operations_administrator`: read-only overview and account lists.
- `finance_administrator`: read-only overview, account, and transaction lists.
- `customer_support_administrator`, `security_administrator`, and `vault_administrator`: no routes granted yet; their permissions stay empty until dedicated, reviewed APIs exist.

All admin writes remain disabled. Current allowlisted administrators retain super-administrator behavior unless a reviewed server-side role assignment is configured. No role assignments were changed in this release.


## Encrypted Private Vault transaction notes

- `GET /api/bank/vault/transaction-notes?transactionId=<uuid>`, `PUT` and `DELETE` are gated by a verified Clerk session, the per-device Vault session token, and a current paid or admin-granted Vault entitlement.
- Notes are encrypted by the Worker with AES-256-GCM before database storage. The user and transaction identifiers are authenticated as additional data; plaintext is returned only after successful decryption.
- A customer can attach a note only to a transaction where they are the sender, recipient, or initiator. Database RLS independently scopes note rows to the verified Clerk subject.
- Note size is limited to 5,000 characters. No transaction, wallet, balance, or ledger fields are modified.
- The production table was empty at implementation time, so the migration can enforce one note per customer/transaction pair without converting existing plaintext records.
- Key derivation uses the existing `SESSION_SECRET`; rotating that secret will make existing encrypted notes unreadable unless a key-rotation process is implemented. Preserve the secret and plan key rotation before changing it.
