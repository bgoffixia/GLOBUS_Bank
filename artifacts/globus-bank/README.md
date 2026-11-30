# DUTSTAR Bank

DUTSTAR Bank is a simulation-only multi-currency wallet and internal-ledger application. It is software for exploring account and ledger workflows—not a licensed bank, custodian, payment institution, or source of real financial balances.

## Current capabilities

- Clerk email sign-in and sign-up, with a server-side DUTSTAR profile.
- USD, EUR, GBP, NGN, CAD and AUD wallets backed by a double-entry ledger.
- Simulated starting value and member-to-member or external-recipient transfer requests.
- Admin-only simulated wallet funding with a recorded reason and audit entry.
- Printable simulation receipts for completed ledger entries.
- Transaction search, user profile settings, and recorded provider-setup requests.
- Server-authorized operations summary, account status actions, and ledger review.
- Public about, help, fees, privacy, terms and contact pages.

Member transfers and admin funding update internal ledger records only. External party names and countries are labels; no outside account is credited. Receipts are internal ledger records, not proof of an external payment. Vault wallet funding creates a balanced internal DUTSTAR ledger credit after server-side access, account, wallet, restriction, amount, and transaction-PIN checks. It does not receive, hold, or move outside funds. Withdrawals and currency exchanges are not connected to a provider and remain internal request records.

## Deployment and configuration status

This repository is a source-code replacement snapshot, not a production-ready DUTSTAR deployment. The source application originally used a Replit/Vercel-oriented workspace setup. The production target for DUTSTAR is Cloudflare, with the public application domain `https://www.bank.dutstar.online`; Cloudflare Worker/API routing, build output, environment bindings, and custom-domain validation must be adapted and tested before deployment.

The application uses Supabase PostgreSQL and Clerk. Configure production secrets only in the appropriate Cloudflare/Supabase/Clerk secret stores; never commit credentials or place private keys in `VITE_*` variables. Preserve the existing production Clerk application and its users. Do not run production migrations until they have been reviewed and validated against the target Supabase schema.

## Financial product scope

The copied application currently documents simulation-only balances and transfers. Do not represent simulated ledger activity as deposits, withdrawals, bank settlement, or external transfers. Real-money services require an authorized regulated partner, applicable licensing, KYC/AML controls, verified payment integrations, reconciliation, security review, and operational safeguards.

## Verification required before production

- Adapt the API and static frontend for Cloudflare deployment without introducing Railway or Vercel.
- Confirm the frontend uses `https://www.bank.dutstar.online` and the API is same-origin under `/api`.
- Validate Clerk production publishable/secret keys, allowed domains, redirects, and session behavior while preserving existing users.
- Validate Supabase schema and migrations on a production-equivalent branch before production.
- Verify the configured admin allowlist and role checks.
- Run typecheck, unit tests, browser tests, and a complete preview smoke test.
- Confirm TLS/SSL and Cloudflare DNS/custom-domain status before cutover.
