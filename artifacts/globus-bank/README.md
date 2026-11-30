# DUTSTAR Bank

DUTSTAR Bank is a multi-currency account and internal-ledger application. It is software for exploring account and ledger workflows—not a licensed bank, custodian, payment institution, or source of real financial balances.

## Application

- Clerk email sign-in and sign-up with server-side DUTSTAR profiles. Verified-email account creation does not depend on optional profile fields; new customers receive a seven-character `DUT`-prefixed DUTSTAR ID, while existing customer IDs remain unchanged.
- Supabase PostgreSQL-backed wallets and double-entry ledger records.
- Customer dashboard, wallet history, profile, support, Private Vault and admin workspaces.
- Admin allowlist enforced server-side using verified primary Clerk email addresses or explicitly configured Clerk IDs.
- Paystack, Resend and encryption integrations remain server-side and require their production secrets.

Member transfers and funding records update internal ledger records only. External party names and countries are labels; no outside account is credited. Receipts are internal ledger records, not proof of an external payment. Withdrawals remain request/approval records unless an authorized external payout integration is separately implemented and approved.

## Production target

The intended production host is Cloudflare at `https://www.bank.dutstar.online`. The frontend is built as static assets and served by Workers Static Assets. The Express API runs in a Cloudflare Container and is reached through the same-origin `/api/*` Worker route. The container connects to the existing Supabase PostgreSQL database through Hyperdrive or a separately configured direct connection string.

The existing production Clerk application and its users must be preserved. Do not recreate Clerk users or rotate the existing bank-details encryption key during the rebrand.

See [DEPLOYMENT.md](../../DEPLOYMENT.md) for Cloudflare bindings, required secrets, schema compatibility checks and the production release checklist.

## Development

Use Node.js 24 and pnpm 10.26.1:

```sh
pnpm install --frozen-lockfile
PORT=24083 BASE_PATH=/ pnpm run build
pnpm run typecheck
```

The API container image is built from the repository-root `Dockerfile`. The Cloudflare Worker configuration is in `workers/dutstar-bank-api/wrangler.jsonc`.

## Safety boundary

This project must not represent internal ledger activity as external bank settlement or real-money transfers. Real-money services require appropriate licensing, regulated partners, KYC/AML controls, verified payment integrations, reconciliation, security review and operational safeguards.
