# DUTSTAR parity integration — rebased release plan

Status: integration branch created from current `main`; no production changes.

## Reconciliation baseline
- Target: `https://www.bank.dutstar.online`
- Integration branch: `integration/dutstar-parity-rebased`
- Source parity branch: `feature/dutstar-globus-parity`
- Source PR: #35 (draft; not merged)
- Current production security baseline: signed Clerk identity verifier is enforced by the six customer ownership RLS policies.
- Current production dashboard was confirmed working by the operator after that RLS cutover.

## Reconciliation findings
- PR #35 diverges from current main: 34 commits ahead, 2 commits behind.
- PR #35's current head is `1237a4d2454845a2cc1704a8660231fea6c38965`.
- CI and DUTSTAR verification on that head passed (runs #477 and #403).
- Cloudflare preview build for that head failed; the branch is not release-ready.
- The PR includes a draft SQL file for signed identity RLS. Do not apply it: production already has the signed verifier and cutover migrations.
- Saved payment methods remain fail-closed until explicit least-privilege database grants and owner policies are reviewed and tested.
- No live money movement, deposits, withdrawals, or external settlement may be enabled by this integration.

## Selective port completed in this branch
- Mobile viewport flex sizing, safe-area spacing, landing hero test hook, and French hero translations.
- CI re-enables support messaging and mobile viewport regression checks and adds Personal Finance and receipt-preference regression suites.
- Worker adds authenticated receipt preference GET/PATCH, read-only exchange-rate GET, Personal Finance overview GET, signed-64-bit minor-unit validation, and accurate Private Vault entitlement reporting.
- Worker changes preserve the current-main HMAC signer and set the signed identity transaction context. Customer database transactions now fail closed if `DB_IDENTITY_HMAC_SECRET` is missing; there is no silent fallback to legacy GUC-only authorization.
- Added migration `20261128212000_dutstar_signed_identity_finance_rls.sql` to replace legacy GUC-only finance ownership policies with the production signed identity verifier. This migration is committed to this branch only and has NOT been applied to production.
- Extended the signed-identity migration to all remaining customer-owned Worker policies found in the live audit: ledger entries, notifications, restrictions, sandbox requests, support conversations/messages, Vault passcode reset tokens, Paystack event records, and Vault sessions. Existing operation scopes and support-category restrictions are preserved. Branch-only; NOT applied to production.
- Added receipt catalog migration `20261128_dutstar_receipt_preferences_full_catalog.sql` to align the database constraint with all 11 API-supported layouts and grant the Worker only the `preferred_receipt_template` and `updated_at` columns. Live audit confirmed the 11-value constraint already exists, but the Worker column-level UPDATE grant is missing. Branch-only; NOT applied to production.
- Added regression assertions for the full receipt catalog and all signed-identity policies in the follow-on migration.

## Remaining release gates
1. Complete CI and DUTSTAR verification on the final branch head, including receipt, finance, support and Playwright suites.
2. Review the finance RLS migration in staging or a controlled database validation before any production application.
3. Keep saved-payment methods disabled until encryption lifecycle, owner-scoped policies, exact grants, entitlement checks, method cap, and cross-customer tests pass.
4. Reconcile remaining parity items (admin APIs, private vault file handling, push delivery, transfer workflow) in separately reviewed increments.
5. Keep real-money movement, deposits, withdrawals and external settlement disabled.
6. Do not merge or deploy until all release gates pass and the production owner explicitly approves.

## Explicitly out of scope
- No production database DDL, grants, policies, data or balances changed.
- No Cloudflare Worker production deployment, DNS or domain changes.
- No Clerk, Supabase, Paystack or session secrets changed.
- No enabling of simulated transfer endpoints as live settlement.
