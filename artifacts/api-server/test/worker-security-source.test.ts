import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workerSource = readFileSync(
  new URL("../../../workers/dutstar-bank-api/src/index.ts", import.meta.url),
  "utf8",
);

test("Worker admin allowlist is based on Clerk's verified primary email", () => {
  assert.ok(workerSource.includes("https://api.clerk.com/v1/users/"));
  assert.ok(workerSource.includes("identity.primary_email_address_id"));
  assert.ok(workerSource.includes('primary.verification?.status !== "verified"'));
  assert.ok(workerSource.includes('env.DUTSTAR_ADMIN_EMAILS || ""'));
  assert.ok(workerSource.includes("email.trim().toLowerCase()"));
  assert.ok(workerSource.includes("allowed.has(normalized)"));
});

test("admin summary and withdrawal queue use the restricted read-only capability", () => {
  const helperStart = workerSource.indexOf("async function withAdminOverviewRead");
  const helperEnd = workerSource.indexOf("async function withAdminSettingsRead", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = workerSource.slice(helperStart, helperEnd);
  assert.ok(helper.includes('BEGIN READ ONLY'));
  assert.ok(helper.includes('SET LOCAL ROLE dutstar_admin_read'));
  assert.ok(helper.includes('private.dutstar_admin_overview_v1($1)'));
  assert.ok(!helper.includes("withCustomerRead("));
  assert.ok(!helper.includes("withCustomerWrite("));

  const summaryRoute = workerSource.indexOf('url.pathname === "/api/bank/admin/summary"');
  const queueRoute = workerSource.indexOf('url.pathname === "/api/bank/admin/ledger-requests"');
  const catchAll = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))');
  assert.ok(summaryRoute >= 0 && queueRoute >= 0 && catchAll > queueRoute);
  const firstAdminSlice = workerSource.slice(summaryRoute - 100, catchAll);
  assert.ok(firstAdminSlice.includes("verifyClerkSession(request, env)"));
  assert.ok(firstAdminSlice.includes("getAdminAuthorization(claims.sub, env)"));
  assert.ok(firstAdminSlice.includes('"admin:overview:read"'));
  assert.ok(firstAdminSlice.includes("requiredPermission"));
  assert.ok(firstAdminSlice.includes("withAdminOverviewRead"));
  assert.ok(firstAdminSlice.includes("INVALID_ADMIN_QUEUE_FILTER"));
  assert.ok(firstAdminSlice.includes("ADMIN_OVERVIEW_UNAVAILABLE"));
  assert.ok(!firstAdminSlice.includes("withCustomerRead("));
  assert.ok(!firstAdminSlice.includes("withCustomerWrite("));
});

test("unimplemented admin operations remain authenticated and fail closed", () => {
  const catchAll = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))');
  const dashboard = workerSource.indexOf('if (url.pathname === "/api/bank/dashboard"', catchAll);
  assert.ok(catchAll >= 0 && dashboard > catchAll);
  const block = workerSource.slice(catchAll, dashboard);
  assert.ok(block.includes("getAllowlistedAdminEmail(claims.sub, env)"));
  assert.ok(block.includes('return json({ error: "ADMIN_API_NOT_MIGRATED" }, 503)'));
  assert.ok(!block.includes("withCustomerRead("));
  assert.ok(!block.includes("withCustomerWrite("));
  assert.ok(!block.includes("SET LOCAL ROLE dutstar_api"));
});

test("saved payment method list is owner-filtered and never selects encrypted account data", () => {
  const start = workerSource.indexOf('if (url.pathname === "/api/bank/saved-payment-methods" && request.method === "GET")');
  const end = workerSource.indexOf('if (url.pathname === "/api/bank/saved-payment-methods" && request.method === "POST")', start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("WHERE user_id = $1 AND deleted_at IS NULL"));
  assert.ok(route.includes("withCustomerRead(env, claims.sub"));
  assert.ok(route.includes("last_four"));
  assert.ok(!route.includes("account_number_encrypted"));
});

test("saved bank details are encrypted with the existing V1 context and only owner-scoped writes are allowed", () => {
  const cryptoStart = workerSource.indexOf("const BANK_ACCOUNT_AAD");
  const cryptoEnd = workerSource.indexOf("type ClerkClaims", cryptoStart);
  assert.ok(cryptoStart >= 0 && cryptoEnd > cryptoStart);
  const crypto = workerSource.slice(cryptoStart, cryptoEnd);
  assert.ok(crypto.includes("await env.BANK_DETAILS_ENCRYPTION_KEY.get()"));
  assert.ok(crypto.includes("globus-private-data-key:v1\\0"));
  assert.ok(crypto.includes('globus-bank-saved-account:v1'));
  assert.ok(crypto.includes('AES-GCM'));

  const start = workerSource.indexOf('if (url.pathname === "/api/bank/saved-payment-methods" && request.method === "POST")');
  const end = workerSource.indexOf("const savedPaymentMethodDeleteMatch", start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
  assert.ok(route.includes("PRIVATE_VAULT_ACCESS_REQUIRED"));
  assert.ok(route.includes("account_number_encrypted"));
  assert.ok(route.includes("bank_audit_logs"));
  assert.ok(!route.includes("RETURNING id, method, card_brand, bank_name, account_holder, account_number_encrypted"));
});

test("saved payment method RLS migration scopes every write to the signed Clerk subject", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261202090000_dutstar_saved_payment_method_customer_rls.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("FOR SELECT TO dutstar_api"));
  assert.ok(migration.includes("FOR INSERT TO dutstar_api"));
  assert.ok(migration.includes("FOR UPDATE TO dutstar_api"));
  assert.ok(migration.includes("WITH CHECK (user_id = private.dutstar_current_clerk_user_id())"));
  assert.ok(migration.includes("GRANT SELECT, INSERT, UPDATE ON public.bank_saved_payment_methods TO dutstar_api"));
  assert.ok(migration.includes("GRANT INSERT ON public.bank_audit_logs TO dutstar_api"));
});

test("saved payment method deletion is owner-filtered and soft-deletes only", () => {
  const start = workerSource.indexOf("const savedPaymentMethodDeleteMatch");
  const end = workerSource.indexOf('if (url.pathname === "/api/bank/wallets"', start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
  assert.ok(route.includes("WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL"));
  assert.ok(route.includes("SET deleted_at = now()"));
  assert.ok(!route.includes("DELETE FROM public.bank_saved_payment_methods"));
});

test("admin routes cannot fall back to the customer database identity", () => {
  const adminBlockStart = workerSource.indexOf(
    'if (url.pathname.startsWith("/api/bank/admin/"))',
  );
  const adminBlockEnd = workerSource.indexOf(
    'if (url.pathname === "/api/bank/dashboard"',
    adminBlockStart,
  );
  assert.ok(adminBlockStart >= 0 && adminBlockEnd > adminBlockStart);
  const adminBlock = workerSource.slice(adminBlockStart, adminBlockEnd);
  assert.ok(adminBlock.includes("getAllowlistedAdminEmail(claims.sub, env)"));
  assert.ok(adminBlock.includes('return json({ error: "ADMIN_API_NOT_MIGRATED" }, 503)'));
  assert.ok(!adminBlock.includes("withCustomerRead("));
  assert.ok(!adminBlock.includes("withCustomerWrite("));
  assert.ok(!adminBlock.includes("SET LOCAL ROLE"));
  assert.ok(!adminBlock.includes("DB_IDENTITY_HMAC_SECRET"));
});

test("customer identity signer remains a separate short-lived customer scope", () => {
  const signerStart = workerSource.indexOf("async function createDatabaseIdentityToken(");
  const signerEnd = workerSource.indexOf("/**\n * Restricted admin read capability", signerStart);
  assert.ok(signerStart >= 0 && signerEnd > signerStart);
  const signer = workerSource.slice(signerStart, signerEnd);
  assert.ok(signer.includes("sub: clerkUserId"));
  assert.ok(signer.includes("iat: now"));
  assert.ok(signer.includes("exp: now + 90"));
  assert.ok(!signer.includes("admin"));
});

test("exchange-rate Data API migration is opt-in and fails closed without Clerk role", () => {
  assert.ok(workerSource.includes('env.SUPABASE_EXCHANGE_RATES_ENABLED === "true"'));
  assert.ok(workerSource.includes('claims.role !== "authenticated"'));
  assert.ok(workerSource.includes('SUPABASE_AUTH_CLAIM_NOT_CONFIGURED'));
  assert.ok(workerSource.includes("fetchExchangeRatesFromSupabase"));
  const exchangeListStart = workerSource.indexOf('url.pathname === "/api/bank/exchange-rates" && request.method === "GET"');
  const start = workerSource.indexOf('if (env.SUPABASE_EXCHANGE_RATES_ENABLED === "true")', exchangeListStart);
  const end = workerSource.indexOf("// Existing Hyperdrive implementation remains the default rollback path", start);
  assert.ok(start >= 0 && end > start);
  const enabledPath = workerSource.slice(start, end);
  assert.ok(enabledPath.includes('return json({ error: "EXCHANGE_RATES_UNAVAILABLE" }, 503)'));
  assert.ok(!enabledPath.includes("withCustomerRead("));
});

test("exchange-rate Data API adapter never uses a service-role credential", () => {
  const adapter = readFileSync(
    new URL("../../../workers/dutstar-bank-api/src/exchange-rates-data-api.ts", import.meta.url),
    "utf8",
  );
  assert.ok(adapter.includes('method: "GET"'));
  assert.ok(adapter.includes('apikey: publishableKey'));
  assert.ok(adapter.includes('authorization: `Bearer ${clerkSessionToken}`'));
  assert.ok(!adapter.includes("service_role"));
  assert.ok(adapter.includes("source_currency,destination_currency,rate,updated_at"));
});

test("private Vault initialization is authenticated, four-digit, salted, and customer-scoped", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/vault/status" && request.method === "POST"');
  const end = workerSource.indexOf('url.pathname === "/api/bank/vault/status" && request.method === "GET"', start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("!/^\\d{4}$/.test(body.passcode)"));
  assert.ok(route.includes("randomBytes(16)"));
  assert.ok(route.includes("scryptCallback"));
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
  assert.ok(route.includes("WHERE id = $1 FOR UPDATE"));
  assert.ok(route.includes("VAULT_ALREADY_CONFIGURED"));
  assert.ok(route.includes("initialize_private_vault"));
});


test("admin overview SQL grants only the fixed read capability", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261129210000_dutstar_admin_summary_withdrawal_read.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("CREATE ROLE dutstar_admin_fn NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT"));
  assert.ok(migration.includes("CREATE ROLE dutstar_admin_read NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT"));
  assert.ok(migration.includes("SECURITY DEFINER"));
  assert.ok(migration.includes("SET search_path = ''"));
  assert.ok(migration.includes("private.dutstar_admin_overview_v1"));
  assert.ok(migration.includes("REVOKE dutstar_admin_fn FROM postgres"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_overview_v1(text) TO dutstar_admin_read"));
  assert.ok(migration.includes("LIMIT 100"));
  assert.ok(migration.includes("WHERE type = 'withdrawal'"));
  assert.ok(migration.includes("status IN ('pending_review', 'pending_provider_setup')"));
  assert.ok(!migration.includes("GRANT SELECT ON TABLE"));
  assert.ok(!migration.includes("GRANT INSERT"));
  assert.ok(!migration.includes("GRANT UPDATE"));
  assert.ok(!migration.includes("GRANT DELETE"));
});


test("finance report Worker API is authenticated, owner-scoped, bounded and read-only", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/personal-finance/report"');
  const end = workerSource.indexOf('url.pathname === "/api/bank/personal-finance/loan-applications"', start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("withCustomerRead(env, claims.sub"));
  assert.ok(route.includes("t.status IN ('completed','reversed')"));
  assert.ok(route.includes("LIMIT 20"));
  assert.ok(route.includes("FINANCE_REPORT_UNAVAILABLE"));
  assert.ok(!route.includes("withCustomerWrite("));
  assert.ok(!route.includes("INSERT INTO public.bank_"));
  assert.ok(!route.includes("UPDATE public.bank_"));
});

test("Private Vault unlock route matches the published API contract", () => {
  assert.ok(workerSource.includes(
    'url.pathname === "/api/bank/vault/unlock" || url.pathname === "/api/bank/vault/session"',
  ));
  const routeStart = workerSource.indexOf(
    'url.pathname === "/api/bank/vault/unlock" || url.pathname === "/api/bank/vault/session"',
  );
  const routeEnd = workerSource.indexOf('if (url.pathname === "/api/bank/vault/session/lock"', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const route = workerSource.slice(routeStart, routeEnd);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
  assert.ok(route.includes("VAULT_PASSCODE_INCORRECT"));
});


test("admin workspace list routes are allowlisted, bounded and read-only", () => {
  const routeStart = workerSource.indexOf('url.pathname === "/api/bank/admin/users"');
  const routeEnd = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const route = workerSource.slice(routeStart, routeEnd);
  assert.ok(route.includes("getAdminAuthorization(claims.sub, env)"));
  assert.ok(route.includes("adminHasPermission(authorization, requiredPermission)"));
  assert.ok(route.includes("withAdminWorkspaceRead"));
  assert.ok(route.includes("Math.min(parsed,max)"));
  assert.ok(route.includes('return json({ error: "INVALID_ADMIN_CURRENCY" },400)'));
  assert.ok(!route.includes("withCustomerWrite("));
  assert.ok(!route.includes("UPDATE public.bank_"));
  assert.ok(!route.includes("INSERT INTO public.bank_"));
  const helperStart = workerSource.indexOf("async function withAdminWorkspaceRead");
  const helperEnd = workerSource.indexOf("async function withCustomerRead", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = workerSource.slice(helperStart, helperEnd);
  assert.ok(helper.includes("BEGIN READ ONLY"));
  assert.ok(helper.includes("SET LOCAL ROLE dutstar_admin_read"));
  assert.ok(helper.includes("private.dutstar_admin_workspace_read_v1"));
});

test("admin workspace migration exposes only bounded read-only list function", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261129230000_dutstar_admin_workspace_read.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("SECURITY DEFINER"));
  assert.ok(migration.includes("SET search_path = ''"));
  assert.ok(migration.includes("private.dutstar_admin_workspace_read_v1"));
  assert.ok(migration.includes("LIMIT v_size OFFSET"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_workspace_read_v1"));
  assert.ok(!migration.includes("GRANT INSERT"));
  assert.ok(!migration.includes("GRANT UPDATE"));
  assert.ok(!migration.includes("GRANT DELETE"));
});


test("remembered Vault sessions use a secure HttpOnly cookie and revalidate entitlement", () => {
  assert.ok(workerSource.includes('const VAULT_DEVICE_COOKIE = "dutstar_vault_device"'));
  assert.ok(workerSource.includes("HttpOnly; SameSite=Strict"));
  assert.ok(workerSource.includes('const VAULT_DEVICE_COOKIE_PATH = "/api/bank/vault"'));
  assert.ok(workerSource.includes('url.pathname === "/api/bank/vault/session" && request.method === "GET"'));
  const statusStart = workerSource.indexOf('url.pathname === "/api/bank/vault/session" && request.method === "GET"');
  const unlockStart = workerSource.indexOf('url.pathname === "/api/bank/vault/unlock" || url.pathname === "/api/bank/vault/session"', statusStart);
  assert.ok(statusStart >= 0 && unlockStart > statusStart);
  const statusRoute = workerSource.slice(statusStart, unlockStart);
  assert.ok(statusRoute.includes("vaultSessionTokenHash(token)"));
  assert.ok(statusRoute.includes("s.expires_at > now()"));
  assert.ok(!statusRoute.includes("vault_subscription_expires_at"));
  assert.ok(!statusRoute.includes("bank_vault_admin_entitlements"));
  assert.ok(statusRoute.includes("s.expires_at > now()"));
  assert.ok(statusRoute.includes("withCustomerRead(env, claims.sub"));
  const unlockEnd = workerSource.indexOf('if (url.pathname === "/api/bank/vault/session/lock"', unlockStart);
  const unlockRoute = workerSource.slice(unlockStart, unlockEnd);
  assert.ok(unlockRoute.includes("rememberedDevice"));
  assert.ok(unlockRoute.includes("vaultDeviceCookie"));
  assert.ok(unlockRoute.includes("sessionToken: rememberedDevice ? null : result.token"));
  assert.ok(unlockRoute.includes("PIN unlock establishes a short-lived authenticated Vault session"));
  assert.ok(!unlockRoute.includes("VAULT_SUBSCRIPTION_REQUIRED"));
});

test("Vault billing reads server-priced plans behind an active Vault session", () => {
  const start = workerSource.indexOf('if (url.pathname === "/api/bank/vault/billing" && request.method === "GET")');
  const end = workerSource.indexOf("// Paystack subscription checkout", start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("withCustomerRead(env, claims.sub"));
  assert.ok(route.includes("FROM public.bank_vault_paystack_plans"));
  assert.ok(route.includes("recurringEnabled: false"));
  assert.ok(!route.includes("VAULT_SESSION_REQUIRED"));
  assert.ok(!route.includes("request.json"));
  assert.ok(!route.includes("INSERT INTO public.bank_"));
  assert.ok(!route.includes("UPDATE public.bank_"));
});

test("Vault plan catalog policy grants customer API read access only", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261129233000_dutstar_vault_plan_catalog_read.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("FOR SELECT"));
  assert.ok(migration.includes("TO dutstar_api"));
  assert.ok(migration.includes("USING (true)"));
  assert.ok(migration.includes("GRANT SELECT ON TABLE public.bank_vault_paystack_plans TO dutstar_api"));
  assert.ok(migration.includes("REVOKE INSERT, UPDATE, DELETE"));
});


test("Vault first-purchase flow exposes plans before unlock and matches canonical Paystack routes", () => {
  assert.ok(workerSource.includes('url.pathname === "/api/bank/vault/paystack/initialize" || url.pathname === "/api/bank/vault/subscription/initialize"'));
  assert.ok(workerSource.includes('url.pathname === "/api/bank/vault/paystack/verify" || url.pathname === "/api/bank/vault/subscription/verify"'));
  const billingStart = workerSource.indexOf('url.pathname === "/api/bank/vault/billing" && request.method === "GET"');
  const billingEnd = workerSource.indexOf("// Paystack subscription checkout", billingStart);
  assert.ok(billingStart >= 0 && billingEnd > billingStart);
  const billing = workerSource.slice(billingStart, billingEnd);
  assert.ok(billing.includes("verifyClerkSession(request, env)"));
  assert.ok(billing.includes("withCustomerRead(env, claims.sub"));
  assert.ok(!billing.includes("vaultSessionCredential(request)"));
  assert.ok(!billing.includes("VAULT_SESSION_REQUIRED"));

  const initStart = workerSource.indexOf('url.pathname === "/api/bank/vault/paystack/initialize"');
  const initEnd = workerSource.indexOf("async function verifyAndActivatePaystack", initStart);
  const initialize = workerSource.slice(initStart, initEnd);
  assert.ok(initialize.includes('body.autoRenew === true'));
  assert.ok(initialize.includes("VAULT_RECURRING_NOT_AVAILABLE"));
  assert.ok(initialize.includes("body.autoRenew !== undefined"));

  const vaultPanel = readFileSync(
    new URL("../../../artifacts/globus-bank/src/components/private-vault-panel.tsx", import.meta.url),
    "utf8",
  );
  const queryStart = vaultPanel.indexOf("const billing = useGetBankVaultBilling");
  const queryEnd = vaultPanel.indexOf("const initializePaystackPayment", queryStart);
  assert.ok(queryStart >= 0 && queryEnd > queryStart);
  const query = vaultPanel.slice(queryStart, queryEnd);
  assert.ok(query.includes("enabled: status.data?.configured === true"));
  assert.ok(!query.includes("enabled: vaultSessionActive"));
});


test("admin role map is server-side, allowlist-bound, and least-privilege by default", () => {
  assert.ok(workerSource.includes("DUTSTAR_ADMIN_ROLE_MAP?: string"));
  assert.ok(workerSource.includes("async function getAdminAuthorization("));
  assert.ok(workerSource.includes("const email = await getAllowlistedAdminEmail(userId, env)"));
  assert.ok(workerSource.includes("JSON.parse(env.DUTSTAR_ADMIN_ROLE_MAP)"));
  assert.ok(workerSource.includes('assigned ?? "super_administrator"'));
  assert.ok(workerSource.includes("admin:overview:read"));
  assert.ok(workerSource.includes("admin:audit:read"));
  assert.ok(workerSource.includes("admin:customers:read"));
  assert.ok(workerSource.includes("admin:accounts:read"));
  assert.ok(workerSource.includes("admin:transactions:read"));
  assert.ok(workerSource.includes("ADMIN_PERMISSION_DENIED"));
  assert.ok(workerSource.includes('roles: authorization ? [authorization.role] : []'));
  assert.ok(workerSource.includes("permissions: authorization ? authorization.permissions : []"));
  const mapStart = workerSource.indexOf("const DUTSTAR_ADMIN_ROLE_PERMISSIONS");
  const mapEnd = workerSource.indexOf("async function getAdminAuthorization", mapStart);
  assert.ok(mapStart >= 0 && mapEnd > mapStart);
  const matrix = workerSource.slice(mapStart, mapEnd);
  assert.ok(matrix.includes("operations_administrator"));
  assert.ok(matrix.includes("finance_administrator"));
  assert.ok(matrix.includes("customer_support_administrator: ["));
  assert.ok(matrix.includes('"admin:support:read"'));
  assert.ok(matrix.includes('"admin:support:write"'));
  assert.ok(matrix.includes("security_administrator: ["));
  assert.ok(matrix.includes('"admin:audit:read"'));
  assert.ok(matrix.includes("vault_administrator: ["));
  assert.ok(matrix.includes('"admin:vault:read"'));
  assert.ok(matrix.includes('"admin:vault:write"'));
  const accessStart = workerSource.indexOf('url.pathname === "/api/bank/admin/access"');
  const accessEnd = workerSource.indexOf("// Admin summary and ledger request queue", accessStart);
  const access = workerSource.slice(accessStart, accessEnd);
  assert.ok(access.includes("getAdminAuthorization"));
  assert.ok(!access.includes("request.json"));
  assert.ok(!access.includes("request.headers.get"));
});


test("Private Vault transaction notes require an active Vault session and use authenticated encryption", () => {
  assert.ok(workerSource.includes("async function vaultNoteKey(secret: string)"));
  assert.ok(workerSource.includes('name: "AES-GCM"'));
  assert.ok(workerSource.includes("async function encryptVaultNote("));
  assert.ok(workerSource.includes("async function decryptVaultNote("));
  const routeStart = workerSource.indexOf('url.pathname === "/api/bank/vault/transaction-notes"');
  const routeEnd = workerSource.indexOf("// Customer receipt preferences", routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const route = workerSource.slice(routeStart, routeEnd);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("vaultSessionCredential(request)"));
  assert.ok(route.includes("VAULT_SESSION_REQUIRED"));
  assert.ok(route.includes("bank_vault_sessions"));
  assert.ok(route.includes("bank_vault_admin_entitlements"));
  assert.ok(route.includes("vault_subscription_expires_at"));
  assert.ok(route.includes("encryptVaultNote(body.note"));
  assert.ok(route.includes("decryptVaultNote(String(result.rows[0].note)"));
  assert.ok(route.includes("from_user_id = $2 OR to_user_id = $2 OR initiated_by_user_id = $2"));
  assert.ok(route.includes("body.note.length > 5000"));
  assert.ok(route.includes("ON CONFLICT (user_id, transaction_id)"));
  assert.ok(!route.includes("SELECT *"));
});

test("Vault note migration grants only customer-scoped CRUD under RLS", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261129235500_dutstar_vault_encrypted_transaction_notes.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("CREATE UNIQUE INDEX"));
  assert.ok(migration.includes("FOR SELECT TO dutstar_api"));
  assert.ok(migration.includes("FOR INSERT TO dutstar_api"));
  assert.ok(migration.includes("FOR UPDATE TO dutstar_api"));
  assert.ok(migration.includes("FOR DELETE TO dutstar_api"));
  assert.ok(migration.includes("private.dutstar_current_clerk_user_id()"));
  assert.ok(migration.includes("GRANT SELECT, INSERT, UPDATE, DELETE"));
  assert.ok(migration.includes("REVOKE TRUNCATE, REFERENCES, TRIGGER"));
});


test("customer wallet controls are read-only and scoped to the verified Clerk subject", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/wallet-controls"');
  const end = workerSource.indexOf('url.pathname === "/api/bank/wallets"', start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("withCustomerRead(env, claims.sub"));
  assert.ok(route.includes("WHERE user_id = $1"));
  assert.ok(route.includes("transfers_enabled"));
  assert.ok(route.includes("deposits_enabled"));
  assert.ok(route.includes("withdrawals_enabled"));
  assert.ok(route.includes("restriction_reason"));
  assert.ok(!route.includes("withCustomerWrite"));
  assert.ok(!route.includes("UPDATE public.bank_wallets"));
  assert.ok(!route.includes("INSERT INTO public.bank_wallets"));
  assert.ok(!route.includes("DELETE FROM public.bank_wallets"));
});


test("customer notification preferences do not require Vault access and security alerts stay mandatory", () => {
  const start = workerSource.indexOf('if (url.pathname === "/api/bank/notification-preferences"');
  const end = workerSource.indexOf('if (url.pathname === "/api/bank/notifications"', start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
  assert.ok(!route.includes("VAULT_SESSION_REQUIRED"));
  assert.ok(!route.includes("bank_vault_sessions"));
  assert.ok(route.includes('push_security_alerts_enabled = true'));
  assert.ok(route.includes("securityAlertsEnabled: true"));
  assert.ok(!route.includes('"securityAlertsEnabled"'));
});


test("receipt preferences require an active Vault session and current Vault entitlement", () => {
  const start = workerSource.indexOf('if ((url.pathname === "/api/bank/receipt-preferences")');
  const end = workerSource.indexOf("// Exchange-rate table is customer-readable", start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("vaultSessionCredential(request)"));
  assert.ok(route.includes("VAULT_SESSION_REQUIRED"));
  assert.ok(route.includes("vaultSessionTokenHash(token)"));
  assert.ok(route.includes("bank_vault_sessions"));
  assert.ok(route.includes("vault_subscription_status = 'active'"));
  assert.ok(route.includes("vault_subscription_expires_at > now()"));
  assert.ok(route.includes("bank_vault_admin_entitlements"));
  assert.ok(route.includes("VAULT_SESSION_INVALID_OR_EXPIRED"));
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
  assert.ok(route.includes("WHERE id = $1 RETURNING preferred_receipt_template"));
});


test("admin customer detail is permission-gated, bounded, read-only, and excludes credential hashes", () => {
  const start = workerSource.indexOf("async function withAdminCustomerDetailRead");
  const end = workerSource.indexOf("async function withAdminCreditIssue", start);
  assert.ok(start >= 0 && end > start);
  const helper = workerSource.slice(start, end);
  assert.ok(helper.includes("BEGIN READ ONLY"));
  assert.ok(helper.includes("SET LOCAL ROLE dutstar_admin_read"));
  assert.ok(helper.includes("dutstar_admin_customer_detail_v1"));
  assert.ok(!helper.includes("UPDATE public."));
  const routeStart = workerSource.indexOf("const adminUserDetailPrefix");
  const routeEnd = workerSource.indexOf("// Read-only admin workspace lists", routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const route = workerSource.slice(routeStart, routeEnd);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("getAdminAuthorization(claims.sub, env)"));
  assert.ok(route.includes('"admin:customers:read"'));
  assert.ok(route.includes("decodeURIComponent"));
  assert.ok(route.includes("CUSTOMER_NOT_FOUND"));
  assert.ok(!route.includes("request.json"));
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130010000_dutstar_admin_customer_detail_read.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("dutstar_admin_customer_detail_v1"));
  assert.ok(migration.includes("LIMIT 20"));
  assert.ok(migration.includes("LIMIT 50"));
  assert.ok(migration.includes("transaction_pin_hash IS NOT NULL"));
  assert.ok(!migration.includes("'transaction_pin_hash',"));
  assert.ok(!migration.includes("'vault_passcode_hash',"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read"));
  const columnScopeFix = readFileSync(
    new URL("../../../supabase/migrations/20261130030000_dutstar_admin_customer_detail_column_scope.sql", import.meta.url),
    "utf8",
  );
  assert.ok(columnScopeFix.includes("t.id,t.reference,t.initiated_by_user_id"));
  assert.ok(!columnScopeFix.includes("SELECT t.* FROM public.bank_transactions"));
  assert.ok(columnScopeFix.includes("SELECT id,actor_user_id,target_user_id,action,reason,created_at FROM public.bank_audit_logs"));
  assert.ok(!columnScopeFix.includes("SELECT * FROM public.bank_audit_logs"));
});


test("Private Vault wallet controls require an active entitled Vault session and cannot override wallet restrictions", () => {
  const start = workerSource.indexOf("const vaultWalletControlMatch = url.pathname.match(");
  const end = workerSource.indexOf("// Exchange-rate table is customer-readable", start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("vaultSessionCredential(request)"));
  assert.ok(route.includes("vaultSessionTokenHash(token)"));
  assert.ok(route.includes("bank_vault_sessions"));
  assert.ok(route.includes("vault_subscription_status = 'active'"));
  assert.ok(route.includes("bank_vault_admin_entitlements"));
  assert.ok(route.includes("withCustomerRead(env, claims.sub"));
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
  assert.ok(route.includes("restriction_reason IS NULL"));
  assert.ok(route.includes("restricted_at IS NULL"));
  assert.ok(route.includes("restricted_by_user_id IS NULL"));
  assert.ok(route.includes("INVALID_WALLET_CONTROL_INPUT"));
  assert.ok(!route.includes("UPDATE public.bank_transactions"));
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130020000_dutstar_vault_wallet_controls_update.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("GRANT UPDATE ("));
  for (const column of ["transfers_enabled", "deposits_enabled", "withdrawals_enabled", "future_transfer_mode", "updated_at"]) {
    assert.ok(migration.includes(column));
  }
  assert.ok(migration.includes("CREATE POLICY dutstar_api_wallet_owner_update"));
  assert.ok(migration.includes("private.dutstar_current_clerk_user_id()"));
  assert.ok(migration.includes("restricted_by_user_id IS NULL"));
});


test("admin audit log endpoint is Clerk-allowlisted, permission-gated and read-only", () => {
  const helperStart = workerSource.indexOf("async function withAdminAuditLogsRead");
  const helperEnd = workerSource.indexOf("async function withAdminCustomerDetailRead", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = workerSource.slice(helperStart, helperEnd);
  assert.ok(helper.includes("BEGIN READ ONLY"));
  assert.ok(helper.includes("SET LOCAL ROLE dutstar_admin_read"));
  assert.ok(helper.includes("private.dutstar_admin_audit_logs_v1($1,$2,$3,$4)"));
  assert.ok(!helper.includes("withCustomerRead("));
  assert.ok(!helper.includes("withCustomerWrite("));

  const routeStart = workerSource.indexOf('if (url.pathname === "/api/bank/admin/audit-logs"');
  const catchAll = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))');
  assert.ok(routeStart >= 0 && catchAll > routeStart);
  const route = workerSource.slice(routeStart, catchAll);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("getAdminAuthorization(claims.sub, env)"));
  assert.ok(route.includes('adminHasPermission(authorization, "admin:audit:read")'));
  assert.ok(route.includes("INVALID_AUDIT_LOG_FILTER"));
  assert.ok(route.includes("withAdminAuditLogsRead"));
  assert.ok(route.includes("ADMIN_AUDIT_LOGS_UNAVAILABLE"));
  assert.ok(!route.includes("withCustomerRead("));
  assert.ok(!route.includes("withCustomerWrite("));
  assert.ok(workerSource.includes('"admin:audit:read"'));
  const securityRoleStart = workerSource.indexOf('security_administrator: [');
  const securityRoleEnd = workerSource.indexOf('vault_administrator:', securityRoleStart);
  assert.ok(securityRoleStart >= 0 && securityRoleEnd > securityRoleStart);
  assert.ok(workerSource.slice(securityRoleStart, securityRoleEnd).includes('"admin:audit:read"'));
});

test("admin audit log SQL exposes a bounded fixed-purpose read capability only", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130120000_dutstar_admin_audit_logs_read.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("SECURITY DEFINER"));
  assert.ok(migration.includes("SET search_path = ''"));
  assert.ok(migration.includes("private.dutstar_admin_audit_logs_v1"));
  assert.ok(migration.includes("LIMIT v_size OFFSET"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_audit_logs_v1"));
  assert.ok(migration.includes("FROM PUBLIC, anon, authenticated, dutstar_api"));
  assert.ok(!migration.includes("GRANT SELECT ON TABLE"));
  assert.ok(!migration.includes("GRANT INSERT"));
  assert.ok(!migration.includes("GRANT UPDATE"));
  assert.ok(!migration.includes("GRANT DELETE"));
});


test("admin settings read exposes only the safe settings projection", () => {
  const helperStart = workerSource.indexOf("async function withAdminSettingsRead");
  const helperEnd = workerSource.indexOf("async function withAdminAuditLogsRead", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = workerSource.slice(helperStart, helperEnd);
  assert.ok(helper.includes("BEGIN READ ONLY"));
  assert.ok(helper.includes("SET LOCAL ROLE dutstar_admin_read"));
  assert.ok(helper.includes("private.dutstar_admin_settings_read_v1()"));
  assert.ok(!helper.includes("withCustomerRead("));
  assert.ok(!helper.includes("withCustomerWrite("));

  const routeStart = workerSource.indexOf('if (url.pathname === "/api/bank/admin/settings"');
  const auditRoute = workerSource.indexOf('if (url.pathname === "/api/bank/admin/audit-logs"', routeStart);
  const catchAll = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))');
  assert.ok(routeStart >= 0 && auditRoute > routeStart && catchAll > auditRoute);
  const route = workerSource.slice(routeStart, auditRoute);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("getAdminAuthorization(claims.sub, env)"));
  assert.ok(route.includes('adminHasPermission(authorization, "admin:settings:read")'));
  assert.ok(route.includes("withAdminSettingsRead"));
  assert.ok(route.includes("ADMIN_SETTINGS_UNAVAILABLE"));
  assert.ok(!route.includes("withCustomerRead("));
  assert.ok(!route.includes("withCustomerWrite("));
});

test("admin settings SQL never exposes manual Vault payment account details", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130121500_dutstar_admin_settings_read.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("SECURITY DEFINER"));
  assert.ok(migration.includes("SET search_path = ''"));
  assert.ok(migration.includes("private.dutstar_admin_settings_read_v1"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_settings_read_v1()"));
  assert.ok(migration.includes("GRANT SELECT ("));
  assert.ok(!migration.includes("vault_payment_account_number"));
  assert.ok(!migration.includes("vault_payment_account_name"));
  assert.ok(!migration.includes("GRANT SELECT ON TABLE"));
  assert.ok(!migration.includes("GRANT INSERT"));
  assert.ok(!migration.includes("GRANT UPDATE"));
  assert.ok(!migration.includes("GRANT DELETE"));
});


test("admin restrictions endpoint is Clerk-allowlisted, permission-gated and read-only", () => {
  const helperStart = workerSource.indexOf("async function withAdminRestrictionsRead");
  const helperEnd = workerSource.indexOf("async function withAdminSettingsRead", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = workerSource.slice(helperStart, helperEnd);
  assert.ok(helper.includes("BEGIN READ ONLY"));
  assert.ok(helper.includes("SET LOCAL ROLE dutstar_admin_read"));
  assert.ok(helper.includes("private.dutstar_admin_restrictions_read_v1($1,$2,$3,$4,$5)"));
  assert.ok(!helper.includes("withCustomerRead("));
  assert.ok(!helper.includes("withCustomerWrite("));

  const routeStart = workerSource.indexOf('if (url.pathname === "/api/bank/admin/restrictions"');
  const settingsRoute = workerSource.indexOf('if (url.pathname === "/api/bank/admin/settings"', routeStart);
  const catchAll = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))');
  assert.ok(routeStart >= 0 && settingsRoute > routeStart && catchAll > settingsRoute);
  const route = workerSource.slice(routeStart, settingsRoute);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("getAdminAuthorization(claims.sub, env)"));
  assert.ok(route.includes('adminHasPermission(authorization, "admin:restrictions:read")'));
  assert.ok(route.includes("INVALID_RESTRICTION_FILTER"));
  assert.ok(route.includes("withAdminRestrictionsRead"));
  assert.ok(route.includes("ADMIN_RESTRICTIONS_UNAVAILABLE"));
  assert.ok(route.includes('new Set(["page", "pageSize", "type", "status", "search"])'));
  assert.ok(!route.includes("withCustomerRead("));
  assert.ok(!route.includes("withCustomerWrite("));

  const securityRoleStart = workerSource.indexOf('security_administrator: [');
  const securityRoleEnd = workerSource.indexOf('vault_administrator:', securityRoleStart);
  assert.ok(workerSource.includes('"admin:restrictions:read"'));
  assert.ok(securityRoleStart >= 0 && securityRoleEnd > securityRoleStart);
  assert.ok(workerSource.slice(securityRoleStart, securityRoleEnd).includes('"admin:restrictions:read"'));
});

test("admin restrictions SQL is bounded and grants only the fixed-purpose read function", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130123000_dutstar_admin_restrictions_read.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("SECURITY DEFINER"));
  assert.ok(migration.includes("SET search_path = ''"));
  assert.ok(migration.includes("private.dutstar_admin_restrictions_read_v1"));
  assert.ok(migration.includes("LIMIT v_size OFFSET"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_restrictions_read_v1"));
  assert.ok(migration.includes("FROM PUBLIC, anon, authenticated, dutstar_api"));
  assert.ok(migration.includes("Existing restricted dutstar_admin_fn grants and SELECT policies"));
  assert.ok(!migration.includes("CREATE POLICY"));
  assert.ok(!migration.includes("GRANT SELECT ("));
  assert.ok(!migration.includes("GRANT SELECT ON TABLE"));
  assert.ok(!migration.includes("GRANT INSERT"));
  assert.ok(!migration.includes("GRANT UPDATE"));
  assert.ok(!migration.includes("GRANT DELETE"));
});


test("staged customer erasure requires independent approval and supports legal holds", () => {
  assert.ok(workerSource.includes("async function withAdminErasureAction"));
  assert.ok(workerSource.includes("private.dutstar_customer_erasure_action_v1"));
  const requestStart = workerSource.indexOf('url.pathname === "/api/bank/admin/erasure-requests" && request.method === "POST"');
  const requestEnd = workerSource.indexOf("const erasureHoldMatch", requestStart);
  assert.ok(requestStart >= 0 && requestEnd > requestStart);
  const requestRoute = workerSource.slice(requestStart, requestEnd);
  assert.ok(requestRoute.includes('"admin:customers:erase:request"'));
  assert.ok(requestRoute.includes("getAllowlistedAdminEmail(targetUserId, env)"));
  assert.ok(requestRoute.includes("targetUserId === claims.sub"));
  const listStart = workerSource.indexOf('url.pathname === "/api/bank/admin/erasure-requests" && request.method === "GET"');
  const approvalStart = workerSource.indexOf("const erasureApprovalMatch");
  assert.ok(listStart >= 0 && approvalStart > listStart);
  assert.ok(workerSource.slice(listStart, approvalStart).includes('"admin:customers:erase:read"'));
  assert.ok(workerSource.slice(approvalStart).includes('"admin:customers:erase:approve"'));
  assert.ok(workerSource.includes('"admin:security:write"'));
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130133000_dutstar_customer_erasure_workflow.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("CREATE TABLE IF NOT EXISTS private.dutstar_customer_erasure_requests"));
  assert.ok(migration.includes("ENABLE ROW LEVEL SECURITY"));
  assert.ok(migration.includes("independent approval required"));
  assert.ok(migration.includes("blocked_legal_hold"));
  assert.ok(migration.includes("approved_by_user_id <> requested_by_user_id"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_customer_erasure_action_v1"));
  assert.ok(!migration.includes("DELETE FROM public.bank_users"));
  assert.ok(!migration.includes("DELETE FROM auth.users"));
});


test("customer access-control mutations require customer-write permission and a verified admin PIN", () => {
  const routeStart = workerSource.indexOf('url.pathname.startsWith("/api/bank/admin/users/") && url.pathname.endsWith("/access-controls") && request.method === "PATCH"');
  const routeEnd = workerSource.indexOf('url.pathname === "/api/bank/admin/erasure-requests" && request.method === "GET"', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const route = workerSource.slice(routeStart, routeEnd);
  assert.ok(route.includes('"admin:customers:write"'));
  assert.ok(route.includes("verifyAdminActorTransactionPin"));
  assert.ok(route.includes("body.transactionPin"));
  assert.ok(route.includes("withAdminCustomerAccessUpdate"));
  assert.ok(route.includes("targetUserId === claims.sub"));
  assert.ok(workerSource.includes("private.dutstar_admin_customer_access_update_v1"));
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130140000_dutstar_admin_customer_access_controls.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("UPDATE (testing_mode_disabled, transfer_access_granted, support_access_granted, updated_at)"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_access_update_v1"));
  assert.ok(migration.includes("update_customer_access_controls"));
  assert.ok(!migration.includes("GRANT UPDATE ON public.bank_users"));
});


test("admin UI routes destructive erasure through staged review and keeps access controls PIN-confirmed", () => {
  const adminUi = readFileSync(
    new URL("../../../artifacts/globus-bank/src/pages/admin-workspace.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(adminUi.includes("Open staged erasure review"));
  assert.ok(adminUi.includes("Customer data erasure"));
  assert.ok(!adminUi.includes("eraseCustomerData"));
  assert.ok(!adminUi.includes("/api/bank/admin/users/${encodeURIComponent(userId)}/delete"));
  assert.ok(adminUi.includes("accessControlsPin.length !== 6"));
  assert.ok(adminUi.includes("confirmed: true"));
  assert.ok(adminUi.includes("/admin/erasure?userId="));
});


test("admin restriction create and remove routes require permission, confirmation and the administrator PIN", () => {
  const createStart = workerSource.indexOf('if (url.pathname === "/api/bank/admin/restrictions" && request.method === "POST")');
  const removeStart = workerSource.indexOf('const removeRestrictionMatch = url.pathname.match', createStart);
  const readStart = workerSource.indexOf('if (url.pathname === "/api/bank/admin/restrictions" && request.method === "GET")', removeStart);
  assert.ok(createStart >= 0 && removeStart > createStart && readStart > removeStart);
  const createRoute = workerSource.slice(createStart, removeStart);
  const removeRoute = workerSource.slice(removeStart, readStart);
  for (const route of [createRoute, removeRoute]) {
    assert.ok(route.includes('"admin:restrictions:write"'));
    assert.ok(route.includes("verifyAdminActorTransactionPin"));
    assert.ok(route.includes("body.confirmed !== true"));
    assert.ok(route.includes("withAdminRestrictionMutation"));
  }
  assert.ok(createRoute.includes('body.type === "freeze_wallet"'));
  assert.ok(createRoute.includes("WALLET_NOT_OWNED_BY_CUSTOMER"));
  assert.ok(removeRoute.includes("RESTRICTION_ALREADY_REMOVED"));
  assert.ok(workerSource.includes("private.dutstar_admin_restriction_mutation_v1"));
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130143000_dutstar_admin_restriction_mutations.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_restriction_mutation_v1"));
  assert.ok(migration.includes("GRANT UPDATE (status, removed_at, removed_by_user_id, removal_reason)"));
  assert.ok(migration.includes("remaining.restriction_type = 'freeze_wallet'"));
  assert.ok(migration.includes("v_wallet.restricted_by_user_id = v_restriction.created_by_user_id"));
  assert.ok(migration.includes("create_account_restriction"));
  assert.ok(migration.includes("remove_account_restriction"));
  assert.ok(!/SELECT \*|RETURNING \*/i.test(migration));
  assert.ok(!migration.includes("GRANT UPDATE ON public.bank_restrictions"));
});


test("restriction mutation controls are hidden unless the admin access response grants write permission", () => {
  const adminUi = readFileSync(
    new URL("../../../artifacts/globus-bank/src/pages/admin-workspace.tsx", import.meta.url),
    "utf8",
  );
  const pageStart = adminUi.indexOf("function RestrictionsPage(");
  const pageEnd = adminUi.indexOf("\nfunction FundingPage(", pageStart);
  assert.ok(pageStart >= 0 && pageEnd > pageStart);
  const page = adminUi.slice(pageStart, pageEnd);
  assert.ok(page.includes("adminAccess.data?.permissions.includes('admin:restrictions:write')"));
  assert.ok(page.includes("{canWriteRestrictions && <Panel title=\"Create a restriction\""));
  assert.ok(page.includes("canWriteRestrictions && record.status !== 'removed'"));
  assert.ok(page.includes("{removeTarget && canWriteRestrictions && <Modal"));
  const contract = readFileSync(
    new URL("../../../lib/api-zod/src/generated/api.ts", import.meta.url),
    "utf8",
  );
  const accessStart = contract.indexOf("export const GetAdminAccessResponse");
  const accessEnd = contract.indexOf("export const GetAdminSummaryResponse", accessStart);
  assert.ok(accessStart >= 0 && accessEnd > accessStart);
  assert.ok(contract.slice(accessStart, accessEnd).includes('"permissions": zod.array(zod.string())'));
});


test("DUTSTAR deposit and withdrawal requests use the signed customer identity, PIN verification and a fixed-purpose database function", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/ledger-requests" && request.method === "POST"');
  const fallback = workerSource.indexOf('if (url.pathname.startsWith("/api/"))', start);
  assert.ok(start >= 0 && fallback > start);
  const route = workerSource.slice(start, fallback);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("matchesTransactionPin(pin"));
  assert.ok(route.includes("TRANSACTION_PIN_MAX_FAILURES"));
  assert.ok(route.includes("private.dutstar_customer_ledger_request_v1"));
  assert.ok(route.includes("BigInt(amountParts[0])"));
  assert.ok(route.includes("waiting for administrator approval"));
  assert.ok(route.includes("No external payout has been initiated"));
  assert.ok(!route.includes("INSERT INTO public.bank_transactions"));
  assert.ok(!route.includes("INSERT INTO public.bank_ledger_entries"));
});

test("legacy transfer endpoints fail closed instead of implying external settlement", () => {
  assert.ok(workerSource.includes('url.pathname === "/api/bank/transfers" && request.method === "POST"'));
  assert.ok(workerSource.includes('MEMBER_TRANSFERS_RETIRED'));
  assert.ok(workerSource.includes('EXTERNAL_SETTLEMENT_DISABLED'));
  assert.ok(workerSource.includes('}, 410)'));
});

test("customer ledger request SQL is a fixed-purpose signed-identity capability and posts no ledger credit", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261202101500_dutstar_customer_ledger_requests.sql", import.meta.url),
    "utf8",
  );
  const start = migration.indexOf("CREATE OR REPLACE FUNCTION private.dutstar_customer_ledger_request_v1");
  const end = migration.indexOf("$function$;", start);
  assert.ok(start >= 0 && end > start);
  const fn = migration.slice(start, end);
  assert.ok(fn.includes("SECURITY DEFINER"));
  assert.ok(fn.includes("SET search_path = ''"));
  assert.ok(fn.includes("private.dutstar_current_clerk_user_id()"));
  assert.ok(fn.includes("pg_advisory_xact_lock"));
  assert.ok(fn.includes("FOR UPDATE"));
  assert.ok(fn.includes("pending_review"));
  assert.ok(fn.includes("v_balance - v_reserved < p_amount_minor"));
  assert.ok(fn.includes("bank_saved_payment_methods"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_customer_ledger_request_v1"));
  assert.ok(!fn.includes("INSERT INTO public.bank_ledger_entries"));
});


test("DUTSTAR ledger request approvals are allowlisted, permission-gated and transaction-PIN confirmed", () => {
  const start = workerSource.indexOf("const ledgerReviewMatch = url.pathname.match");
  const fallback = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))', start);
  assert.ok(start >= 0 && fallback > start);
  const route = workerSource.slice(start, fallback);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("getAdminAuthorization(claims.sub, env)"));
  assert.ok(route.includes('"admin:funding:review"'));
  assert.ok(route.includes("verifyAdminActorTransactionPin"));
  assert.ok(route.includes("withAdminLedgerReview"));
  assert.ok(!route.includes("withCustomerWrite("));

  const helperStart = workerSource.indexOf("async function withAdminLedgerReview");
  const helperEnd = workerSource.indexOf("async function withAdminCustomerAccessUpdate", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = workerSource.slice(helperStart, helperEnd);
  assert.ok(helper.includes("SET LOCAL ROLE dutstar_admin_write"));
  assert.ok(helper.includes("private.dutstar_admin_review_ledger_request_v1"));
});

test("admin ledger review SQL posts balanced internal entries and never calls an external payout provider", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261202101500_dutstar_customer_ledger_requests.sql", import.meta.url),
    "utf8",
  );
  const start = migration.indexOf("CREATE OR REPLACE FUNCTION private.dutstar_admin_review_ledger_request_v1");
  const end = migration.indexOf("$function$;", start);
  assert.ok(start >= 0 && end > start);
  const fn = migration.slice(start, end);
  assert.ok(fn.includes("SECURITY DEFINER"));
  assert.ok(fn.includes("FOR UPDATE"));
  assert.ok(fn.includes("'internal:deposit-clearing:'"));
  assert.ok(fn.includes("'internal:withdrawal:'"));
  assert.ok(fn.includes("side,amount_minor"));
  assert.ok(fn.includes("approve_ledger_request"));
  assert.ok(fn.includes("reject_ledger_request"));
  assert.ok(fn.includes("No external payout was made"));
  assert.ok(!/https?:\/\//i.test(fn));
});


test("admin ledger request queue returns both deposits and withdrawals through a fixed read-only capability", () => {
  const helperStart = workerSource.indexOf("async function withAdminLedgerRequestsRead");
  const helperEnd = workerSource.indexOf("async function withAdminSettingsRead", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = workerSource.slice(helperStart, helperEnd);
  assert.ok(helper.includes("BEGIN READ ONLY"));
  assert.ok(helper.includes("SET LOCAL ROLE dutstar_admin_read"));
  assert.ok(helper.includes("private.dutstar_admin_ledger_requests_read_v1($1)"));

  const routeStart = workerSource.indexOf('url.pathname === "/api/bank/admin/summary"');
  const detailStart = workerSource.indexOf("// Read-only single-customer detail.", routeStart);
  assert.ok(routeStart >= 0 && detailStart > routeStart);
  const route = workerSource.slice(routeStart, detailStart);
  assert.ok(route.includes('"admin:funding:review"'));
  assert.ok(route.includes("withAdminLedgerRequestsRead"));
  assert.ok(route.includes("requiredPermission"));
  assert.ok(!route.includes("withCustomerRead("));
  assert.ok(!route.includes("withCustomerWrite("));

  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261202110000_dutstar_admin_ledger_request_queue_read.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("SECURITY DEFINER"));
  assert.ok(migration.includes("SET search_path = ''"));
  assert.ok(migration.includes("s.type IN ('deposit','withdrawal')"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_ledger_requests_read_v1(text)"));
  assert.ok(!migration.includes("GRANT SELECT ON TABLE"));
  assert.ok(!migration.includes("GRANT UPDATE"));
});


test("Private Vault passcode change requires a live Vault session and revokes every previous session", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/vault/passcode" && request.method === "PATCH"');
  const end = workerSource.indexOf('url.pathname === "/api/bank/vault/status" && request.method === "POST"', start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("vaultSessionCredential(request)"));
  assert.ok(route.includes("vaultSessionTokenHash(token)"));
  assert.ok(route.includes("bank_vault_sessions"));
  assert.ok(route.includes("vault_passcode_hash"));
  assert.ok(route.includes("scryptCallback"));
  assert.ok(route.includes("DELETE FROM public.bank_vault_sessions"));
  assert.ok(route.includes("sessionsRevoked: true"));
});

test("Paystack renewal management sends only the provider email request after a valid Vault session", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/vault/paystack/manage-renewal" && request.method === "POST"');
  const end = workerSource.indexOf('url.pathname === "/api/bank/vault/billing"', start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("vaultSessionCredential(request)"));
  assert.ok(route.includes("vault_subscription_auto_renew"));
  assert.ok(route.includes("/manage/email"));
  assert.ok(route.includes('method: "POST"'));
  assert.ok(route.includes("PAYSTACK_RENEWAL_NOT_LINKED"));
  assert.ok(!route.includes("request.json"));
});


test("Vault email and receipt preference parity requires a live entitled session and narrow owner-scoped writes", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/vault/transfer-email-alert"');
  const end = workerSource.indexOf("// Customer receipt preferences", start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("hasActiveVaultSession"));
  assert.ok(route.includes("vault_email_alerts_enabled"));
  assert.ok(route.includes("preferred_receipt_template"));
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
  assert.ok(route.includes("supportedTemplates"));
  const helperStart = workerSource.indexOf("async function hasActiveVaultSession");
  const helperEnd = workerSource.indexOf("async function customerProfile", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  assert.ok(workerSource.slice(helperStart, helperEnd).includes("bank_vault_sessions"));
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261202120000_dutstar_customer_notification_preferences.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("GRANT UPDATE ("));
  assert.ok(migration.includes("vault_email_alerts_enabled"));
  assert.ok(migration.includes("preferred_receipt_template"));
  assert.ok(migration.includes("push_transfer_alerts_enabled"));
  assert.ok(!migration.includes("GRANT UPDATE ON TABLE"));
});

test("push preferences preserve each category setting and report push provider as unconfigured", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/push/preferences"');
  const end = workerSource.indexOf("// Customer receipt preferences", start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("push_security_alerts_enabled=coalesce($4,push_security_alerts_enabled)"));
  assert.ok(route.includes("body.securityEnabled ?? null"));
  assert.ok(route.includes("securityEnabled: row.push_security_alerts_enabled !== false"));
  assert.ok(route.includes('configured: false'));
  assert.ok(!route.includes("endpoint_ciphertext"));
  assert.ok(route.includes("configured: false"));
});


test("DUTSTAR exchange-rate quote is authenticated, read-only and supports direct or inverse table rates", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/exchange-rates/quote" && request.method === "GET"');
  const end = workerSource.indexOf("// Exchange-rate table is customer-readable", start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("withCustomerRead(env, claims.sub"));
  assert.ok(route.includes("fetchExchangeRatesFromSupabase"));
  assert.ok(route.includes("1/value"));
  assert.ok(route.includes("fetchReferenceRate"));
  assert.ok(route.includes("Frankfurter reference rate"));
  assert.ok(route.includes("OPEN_EXCHANGE_RATE_INVALID_OR_UNSUPPORTED"));
  assert.ok(!route.includes("INSERT INTO public.bank_"));
  assert.ok(!route.includes("UPDATE public.bank_"));
});

test("international bank transfer requests are retired and cannot create external payout requests", () => {
  const start = workerSource.indexOf('url.pathname === "/api/bank/international-transfer-requests"');
  const end = workerSource.indexOf("// Exchange-rate table is customer-readable", start);
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);
  assert.ok(route.includes("INTERNATIONAL_TRANSFERS_RETIRED"));
  assert.ok(route.includes("external payouts are not available"));
  assert.ok(route.includes("}, 410)"));
});


test("admin ledger approval executes under the non-login least-privilege function owner", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261202101500_dutstar_customer_ledger_requests.sql", import.meta.url),
    "utf8",
  );
  const start = migration.indexOf("CREATE OR REPLACE FUNCTION private.dutstar_admin_review_ledger_request_v1");
  const owner = migration.indexOf("ALTER FUNCTION private.dutstar_admin_review_ledger_request_v1", start);
  const end = migration.indexOf("RESET ROLE;", owner);
  assert.ok(start >= 0 && owner > start && end > owner);
  const functionSql = migration.slice(start, migration.indexOf("$function$;", start));
  const acl = migration.slice(owner, end);
  assert.ok(!/SELECT\s+\*/i.test(functionSql));
  assert.ok(acl.includes("OWNER TO dutstar_admin_fn"));
  assert.ok(acl.includes("GRANT EXECUTE ON FUNCTION"));
  assert.ok(acl.includes("TO dutstar_admin_write"));
  assert.ok(migration.includes("GRANT INSERT (transaction_id,wallet_id,account_code,currency,side,amount_minor)"));
  assert.ok(migration.includes("GRANT UPDATE (status) ON public.bank_transactions TO dutstar_admin_fn"));
  assert.ok(migration.includes("GRANT UPDATE (status) ON public.bank_sandbox_requests TO dutstar_admin_fn"));
  assert.ok(migration.includes("GRANT INSERT (user_id,category,title,body,reference)"));
  assert.ok(!acl.includes("OWNER TO postgres"));
});


test("DUTSTAR admin support inbox is permission-gated and uses bounded read-only capabilities", () => {
  const helperStart = workerSource.indexOf("async function withAdminSupportRead");
  const helperEnd = workerSource.indexOf("async function withAdminLedgerRequestsRead", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helpers = workerSource.slice(helperStart, helperEnd);
  assert.ok(helpers.includes("BEGIN READ ONLY"));
  assert.ok(helpers.includes("SET LOCAL ROLE dutstar_admin_read"));
  assert.ok(helpers.includes("dutstar_admin_support_conversations_read_v1"));
  assert.ok(helpers.includes("dutstar_admin_support_messages_read_v1"));
  assert.ok(helpers.includes("SET LOCAL ROLE dutstar_admin_write"));
  assert.ok(helpers.includes("dutstar_admin_support_reply_v1"));
  assert.ok(helpers.includes("dutstar_admin_support_mark_read_v1"));

  const routeStart = workerSource.indexOf('url.pathname === "/api/bank/admin/support/conversations"');
  const routeEnd = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const routes = workerSource.slice(routeStart, routeEnd);
  assert.ok(routes.includes('"admin:support:read"'));
  assert.ok(routes.includes('"admin:support:write"'));
  assert.ok(routes.includes("adminSupportMessagesMatch"));
  assert.ok(routes.includes("adminSupportReadMatch"));
  assert.ok(routes.includes("body.body.trim().length > 4000"));
  assert.ok(routes.includes("INVALID_SUPPORT_FILTER"));
});

test("admin support SQL is bounded and runs through a non-login least-privilege function role", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261202130000_dutstar_admin_support_inbox.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("LIMIT 100"));
  assert.ok(migration.includes("LIMIT 500"));
  assert.ok(migration.includes("customer_id"));
  assert.ok(migration.includes("OWNER TO dutstar_admin_fn"));
  assert.ok(migration.includes("TO dutstar_admin_read"));
  assert.ok(migration.includes("TO dutstar_admin_write"));
  assert.ok(migration.includes("GRANT INSERT (conversation_id,sender_user_id,sender_role,body,created_at)"));
  assert.ok(migration.includes("GRANT UPDATE (status,customer_unread,admin_unread,last_message_at,updated_at)"));
  assert.ok(!migration.includes("GRANT SELECT ON TABLE public.bank_support_messages"));
  assert.ok(!migration.includes("GRANT UPDATE ON TABLE public.bank_support_conversations"));
});

test("DUTSTAR Vault entitlement administration is PIN-gated and calls fixed-purpose functions", () => {
  const start=workerSource.indexOf('url.pathname === "/api/bank/admin/vault-entitlements"');
  const end=workerSource.indexOf("// R2 Vault files",start);
  assert.ok(start>=0 && end>start);
  const route=workerSource.slice(start,end);
  assert.ok(route.includes('"admin:vault:write"'));
  assert.ok(route.includes("verifyAdminActorTransactionPin"));
  assert.ok(route.includes("dutstar_admin_vault_entitlement_grant_v1"));
  assert.ok(route.includes("dutstar_admin_vault_entitlement_revoke_v1"));
  assert.ok(route.includes("SET LOCAL ROLE dutstar_admin_write"));
});

test("DUTSTAR private Vault file endpoints require Vault session, client encryption, owner RLS and private R2", () => {
  const start=workerSource.indexOf('const vf="/api/bank/vault/files"');
  const end=workerSource.indexOf('if (url.pathname.startsWith("/api/"))',start);
  assert.ok(start>=0 && end>start);
  const route=workerSource.slice(start,end);
  assert.ok(route.includes("hasActiveVaultSession"));
  assert.ok(route.includes('x-vault-encrypted'));
  assert.ok(route.includes("application/octet-stream"));
  assert.ok(route.includes("env.PRIVATE_FILES"));
  assert.ok(route.includes("withCustomerRead"));
  assert.ok(route.includes("withCustomerWrite"));
  assert.ok(!route.includes("public URL"));
  const migration=readFileSync(new URL("../../../supabase/migrations/20261202140000_dutstar_vault_private_files_and_entitlement_admin.sql",import.meta.url),"utf8");
  assert.ok(migration.includes("private.dutstar_current_clerk_user_id()"));
  assert.ok(migration.includes("OWNER TO dutstar_admin_fn"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_vault_entitlement_grant_v1"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_vault_entitlement_revoke_v1"));
  assert.ok(migration.includes("size_bytes <= 10485760"));
});

test("DUTSTAR Vault email branding settings are Vault-session gated and owner scoped",()=>{
  const start=workerSource.indexOf('url.pathname==="/api/bank/vault/email-settings"');
  const end=workerSource.indexOf('if (url.pathname.startsWith("/api/"))',start);
  assert.ok(start>=0&&end>start);
  const route=workerSource.slice(start,end);
  assert.ok(route.includes("hasActiveVaultSession"));
  assert.ok(route.includes("withCustomerRead"));
  assert.ok(route.includes("withCustomerWrite"));
  assert.ok(route.includes("senderName"));
  assert.ok(route.includes("brandColor"));
  assert.ok(route.includes("includeReference"));
  const migration=readFileSync(new URL("../../../supabase/migrations/20261202150000_dutstar_vault_email_branding_settings.sql",import.meta.url),"utf8");
  assert.ok(migration.includes("private.dutstar_current_clerk_user_id()"));
  assert.ok(migration.includes("GRANT SELECT"));
  assert.ok(migration.includes("UPDATE (sender_name,brand_color,receipt_footer,include_reference,include_wallet_label,updated_at)"));
  assert.ok(migration.includes("length(receipt_footer) <= 300"));
});

test("DUTSTAR push subscriptions are encrypted at rest and VAPID wakeup delivery is fail-closed",()=>{
  const start=workerSource.indexOf('url.pathname==="/api/bank/push/subscriptions"');
  const end=workerSource.indexOf('if (url.pathname.startsWith("/api/"))',start);
  assert.ok(start>=0&&end>start);
  const route=workerSource.slice(start,end);
  assert.ok(route.includes("encryptPushSubscription"));
  assert.ok(route.includes("decryptPushSubscription"));
  assert.ok(route.includes("sendPushWakeup"));
  assert.ok(route.includes("PUSH_VAPID_PUBLIC_KEY"));
  assert.ok(route.includes("PUSH_DELIVERY_NOT_CONFIGURED"));
  assert.ok(route.includes("withCustomerRead"));
  assert.ok(route.includes("withCustomerWrite"));
  const migration=readFileSync(new URL("../../../supabase/migrations/20261202160000_dutstar_push_subscription_lifecycle.sql",import.meta.url),"utf8");
  assert.ok(migration.includes("private.dutstar_current_clerk_user_id()"));
  assert.ok(migration.includes("encrypted_subscription"));
  assert.ok(migration.includes("DELETE ON public.bank_push_subscriptions TO dutstar_api"));
});

test("DUTSTAR administrator customer, wallet and transaction mutations require permissions and PIN",()=>{
  const start=workerSource.indexOf("const adminMutationMatch=");
  const end=workerSource.indexOf('if (url.pathname.startsWith("/api/"))',start);
  assert.ok(start>=0&&end>start);
  const route=workerSource.slice(start,end);
  assert.ok(route.includes("admin:customers:write"));
  assert.ok(route.includes("admin:accounts:write"));
  assert.ok(route.includes("admin:transactions:write"));
  assert.ok(route.includes("verifyAdminActorTransactionPin"));
  assert.ok(route.includes("dutstar_admin_customer_wallet_transaction_mutation_v1"));
  assert.ok(route.includes("SET LOCAL ROLE dutstar_admin_write"));
  assert.ok(route.includes("ADMIN_CANNOT_CHANGE_OWN_STATUS"));
  const migration=readFileSync(new URL("../../../supabase/migrations/20261202170000_dutstar_admin_customer_wallet_transaction_mutations.sql",import.meta.url),"utf8");
  assert.ok(migration.includes("OWNER TO dutstar_admin_fn"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_wallet_transaction_mutation_v1"));
  assert.ok(migration.includes("UPDATE public.bank_users SET account_status"));
  assert.ok(migration.includes("UPDATE public.bank_wallets SET"));
  assert.ok(migration.includes("UPDATE public.bank_transactions SET status"));
  assert.ok(migration.includes("UPDATE public.bank_transactions SET transaction_date"));
  assert.ok(migration.includes("INSERT INTO public.bank_audit_logs"));
  assert.ok(migration.includes("p_action='customer_profile'"));
});

test("DUTSTAR admin finance, funding review, currency migration and recovery routes are guarded",()=>{
  assert.ok(workerSource.includes("adminFinanceMatch"));
  assert.ok(workerSource.includes("adminFundingCreateMatch"));
  assert.ok(workerSource.includes("adminTransactionReverseMatch"));
  assert.ok(workerSource.includes("Array.isArray(b.conversions)"));
  assert.ok(workerSource.includes("SET LOCAL ROLE dutstar_admin_write"));
  assert.ok(workerSource.includes('"/api/bank/admin/wallet-currency-migration/preview"'));
  assert.ok(workerSource.includes("verifyAdminActorTransactionPin"));
  assert.ok(workerSource.includes("admin:funding:review"));
  assert.ok(workerSource.includes("admin:accounts:write"));
  assert.ok(workerSource.includes("dutstar_admin_finance_mutation_v1"));
  assert.ok(workerSource.includes("globusPasswordResetRequiredAt"));
  assert.ok(workerSource.includes("/sessions/"));
  assert.ok(workerSource.includes("password_reset_audit"));
  const migration=readFileSync(new URL("../../../supabase/migrations/20261202180000_dutstar_admin_finance_and_recovery_workflows.sql",import.meta.url),"utf8");
  for(const action of ["process_transfer","review_funding","create_funding_request","reset_pin","password_reset_audit","convert_wallet","correct_transaction","reverse_transaction"]){
    assert.ok(migration.includes("p_action='"+action+"'"),"missing SQL action "+action);
  }
  assert.ok(migration.includes("insufficient available balance"));
  assert.ok(migration.includes("second-admin review"));
  assert.ok(migration.includes("posted financial history is immutable"));
  assert.ok(migration.includes("reversal_of_transaction_id"));
  assert.ok(migration.includes("admin_reverse_transaction"));
  assert.ok(migration.includes("dutstar-fx:"));
  assert.ok(migration.includes("process_internal_transfer"));
  assert.ok(migration.includes("request_password_reset"));
  assert.ok(migration.includes("REVOKE ALL ON FUNCTION private.dutstar_admin_finance_mutation_v1"));
  assert.equal(migration.split("IF p_action='process_transfer' THEN").length-1,1);
  assert.equal(migration.split("IF p_action='review_funding' THEN").length-1,1);
  const cleaned=readFileSync(new URL("../../../supabase/migrations/20261202190000_dutstar_admin_finance_function_cleanup.sql",import.meta.url),"utf8");
  assert.ok(cleaned.includes("CREATE OR REPLACE FUNCTION private.dutstar_admin_finance_mutation_v1"));
  assert.equal(cleaned.split("IF p_action='process_transfer' THEN").length-1,1);
  assert.equal(cleaned.split("IF p_action='review_funding' THEN").length-1,1);
  assert.ok(cleaned.includes("reverse_transaction"));
  const customerMutation=readFileSync(new URL("../../../supabase/migrations/20261202170000_dutstar_admin_customer_wallet_transaction_mutations.sql",import.meta.url),"utf8");
  assert.ok(customerMutation.includes("posted transaction history is immutable"));
  assert.ok(customerMutation.includes("balanced ledger postings"));
});


test("public customer-ID lookup and transfer inquiry routes are rate-limited and use fixed-purpose SQL functions", () => {
  const lookupStart = workerSource.indexOf('url.pathname === "/api/bank/customer-id/lookup"');
  const inquiryStart = workerSource.indexOf("const inquiryPathMatch", lookupStart);
  const adminStart = workerSource.indexOf("// Administrative access is based", inquiryStart);
  assert.ok(lookupStart >= 0 && inquiryStart > lookupStart && adminStart > inquiryStart);
  const routes = workerSource.slice(lookupStart, adminStart);
  assert.ok(routes.includes('enforcePublicApiRateLimit(request, env, "customer-id-lookup", 8)'));
  assert.ok(routes.includes('enforcePublicApiRateLimit(request, env, "transfer-inquiry", 12)'));
  assert.ok(routes.includes("private.dutstar_public_customer_email_lookup_v1($1)"));
  assert.ok(routes.includes("private.dutstar_public_transfer_inquiry_read_v1($1)"));
  assert.ok(routes.includes("private.dutstar_public_transfer_inquiry_message_v1($1,$2)"));
  assert.ok(routes.includes("vaultSessionTokenHash(token)"));
  assert.ok(!routes.includes("verifyClerkSession"));
  assert.ok(!routes.includes("SELECT email FROM public.bank_users"));
  assert.ok(!routes.includes("FROM public.bank_transfer_inquiry_links"));
});

test("public inquiry SQL uses narrow SECURITY DEFINER capabilities without granting direct link-table access", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261202200000_dutstar_public_lookup_and_transfer_inquiry.sql", import.meta.url),
    "utf8",
  );
  assert.equal((migration.match(/CREATE OR REPLACE FUNCTION private\.dutstar_public_/g) ?? []).length, 3);
  assert.equal((migration.match(/LANGUAGE plpgsql\nSECURITY DEFINER/g) ?? []).length, 3);
  assert.equal((migration.match(/SET search_path = ''/g) ?? []).length, 3);
  assert.ok(migration.includes("OWNER TO postgres"));
  assert.ok(migration.includes("FOR UPDATE OF l"));
  assert.ok(migration.includes("l.revoked_at IS NULL"));
  assert.ok(migration.includes("l.expires_at > v_now"));
  assert.ok(migration.includes("c.category = 'transfer'"));
  assert.ok(migration.includes("sender_user_id, sender_role, body, created_at"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_public_transfer_inquiry_message_v1(text,text) TO dutstar_api"));
  assert.ok(!migration.includes("GRANT SELECT ON public.bank_transfer_inquiry_links"));
  assert.ok(!migration.includes("BYPASSRLS"));
});

test("public API limiter uses strongly consistent SQLite Durable Object storage and never stores raw IP addresses", () => {
  const limiter = readFileSync(
    new URL("../../../workers/dutstar-bank-api/src/public-api-rate-limiter.ts", import.meta.url),
    "utf8",
  );
  assert.ok(workerSource.includes("PUBLIC_API_RATE_LIMITER.idFromName(key)"));
  assert.ok(workerSource.includes("DUTSTAR_PUBLIC_API_RATE_V1:"));
  assert.ok(limiter.includes("this.ctx.storage.sql.exec"));
  assert.ok(limiter.includes("ON CONFLICT(scope) DO UPDATE"));
  assert.ok(limiter.includes("await this.ctx.storage.setAlarm(windowStart + windowMs)"));
  assert.ok(limiter.includes("async alarm(): Promise<void>"));
  assert.ok(limiter.includes("Number(windowSeconds) !== 900"));
  assert.ok(!limiter.includes("cf-connecting-ip"));
  const config = readFileSync(
    new URL("../../../workers/dutstar-bank-api/wrangler.jsonc", import.meta.url),
    "utf8",
  );
  assert.ok(config.includes('"class_name": "PublicApiRateLimiter"'));
  assert.ok(config.includes('"new_sqlite_classes": ['));
});
