import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workerSource = readFileSync(
  new URL("../../../workers/dutstar-bank-api/src/index.ts", import.meta.url),
  "utf8",
);


test("admin-issued credit is Clerk-authenticated, role-gated, bounded and idempotent", () => {
  const routeStart = workerSource.indexOf('url.pathname === "/api/bank/admin/funding" && request.method === "POST"');
  const routeEnd = workerSource.indexOf('if (url.pathname.startsWith("/api/bank/admin/"))', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const route = workerSource.slice(routeStart, routeEnd);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("getAdminAuthorization(claims.sub, env)"));
  assert.ok(route.includes('adminHasPermission(authorization, "admin:credits:issue")'));
  assert.ok(route.includes("targetUserId"));
  assert.ok(route.includes("walletId"));
  assert.ok(route.includes("amountMinor"));
  assert.ok(route.includes("idempotencyKey"));
  assert.ok(route.includes("reason.length < 8"));
  assert.ok(route.includes("withAdminCreditIssue"));
  assert.ok(!route.includes("UPDATE public.bank_wallets"));
  assert.ok(!route.includes("SET balance"));
  const helperStart = workerSource.indexOf("async function withAdminCreditIssue");
  const helperEnd = workerSource.indexOf("async function withCustomerRead", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = workerSource.slice(helperStart, helperEnd);
  assert.ok(helper.includes('SET LOCAL ROLE dutstar_admin_write'));
  assert.ok(helper.includes("private.dutstar_issue_admin_credit_v1"));
  assert.ok(!helper.includes("BEGIN READ ONLY"));
});

test("admin credit issuance SQL posts balanced, immutable, idempotent ledger entries", () => {
  const migration = readFileSync(
    new URL("../../../supabase/migrations/20261130040000_dutstar_admin_credit_issuance.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("CREATE ROLE dutstar_admin_write NOLOGIN"));
  assert.ok(migration.includes("private.dutstar_issue_admin_credit_v1"));
  assert.ok(migration.includes("SECURITY DEFINER"));
  assert.ok(migration.includes("SET search_path = ''"));
  assert.ok(migration.includes("'EQUITY_ADMIN_ADJUSTMENT'"));
  assert.ok(migration.includes("'LIABILITY_CUSTOMER_WALLET'"));
  assert.ok(migration.includes("'admin_credit_issued'"));
  assert.ok(migration.includes("p_idempotency_key"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_issue_admin_credit_v1"));
  assert.ok(!migration.includes("UPDATE public.bank_wallets"));
  assert.ok(!migration.includes("GRANT INSERT ON TABLE public.bank_transactions"));
});


test("admin funding workspace submits credits only through the authenticated Worker API", () => {
  const ui = readFileSync(
    new URL("../../../artifacts/globus-bank/src/pages/admin-workspace.tsx", import.meta.url),
    "utf8",
  );
  const start = ui.indexOf("function FundingPage(");
  const end = ui.indexOf("\nfunction ", start + 10);
  assert.ok(start >= 0 && end > start);
  const fundingPage = ui.slice(start, end);
  assert.ok(fundingPage.includes("useAuth()"));
  assert.ok(fundingPage.includes("getToken()"));
  assert.ok(fundingPage.includes("fetch('/api/bank/admin/funding'"));
  assert.ok(fundingPage.includes("walletId: selectedWallet.id"));
  assert.ok(fundingPage.includes("amountMinor"));
  assert.ok(!fundingPage.includes("direction"));
  assert.ok(!fundingPage.includes("useCreateAdminFunding"));
  assert.ok(!fundingPage.includes("Administrator six-digit PIN"));
});
