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

## Required selective-port gates
1. Compare each changed Worker hunk against current main; preserve all production-only security fixes and current signed identity transaction context.
2. Port customer-facing receipt preferences, exchange rates, Personal Finance overview and validation only after verifying matching production schema and RLS coverage.
3. Keep saved-payment methods disabled until encryption lifecycle, owner-scoped policies, exact grants, entitlement checks, method cap, and cross-customer tests pass.
4. Re-enable support and Playwright CI checks only after validating their fixtures and secrets are present; never disable checks to obtain a green build.
5. Resolve the Cloudflare preview build failure and run current-head CI plus DUTSTAR verification.
6. Open review as draft; do not merge or deploy until all release gates pass and the production owner approves.

## Explicitly out of scope
- No production database DDL, grants, policies, data or balances changed.
- No Cloudflare Worker production deployment, DNS or domain changes.
- No Clerk, Supabase, Paystack or session secrets changed.
- No enabling of simulated transfer endpoints as live settlement.
