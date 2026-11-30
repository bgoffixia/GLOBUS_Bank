import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const worker = readFileSync(new URL("../../../workers/dutstar-bank-api/src/index.ts", import.meta.url), "utf8");
const migration = readFileSync(new URL("../../../supabase/migrations/20261130160000_dutstar_internal_ledger_money_movement.sql", import.meta.url), "utf8");
const transferUi = readFileSync(new URL("../../globus-bank/src/pages/internal-transfer-page.tsx", import.meta.url), "utf8");
const depositUi = readFileSync(new URL("../../globus-bank/src/components/vault-funding-form.tsx", import.meta.url), "utf8");

test("customer internal transfer endpoint requires Clerk session, transaction PIN and idempotency", () => {
  const start = worker.indexOf('url.pathname === "/api/bank/internal-transfers"');
  const end = worker.indexOf("// Read-only customer wallet capabilities", start);
  assert.ok(start >= 0 && end > start);
  const route = worker.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("verifyAdminActorTransactionPin(env, claims.sub, pin)"));
  assert.ok(route.includes("TRANSACTION_PIN_LOCKED"));
  assert.ok(route.includes("idempotencyKey"));
  assert.ok(route.includes("private.dutstar_customer_internal_transfer_v1"));
  assert.ok(route.includes("withCustomerWrite(env, claims.sub"));
});

test("internal transfer database function posts balanced double-entry ledger rows atomically", () => {
  const start = migration.indexOf("CREATE OR REPLACE FUNCTION private.dutstar_customer_internal_transfer_v1");
  const end = migration.indexOf("CREATE OR REPLACE FUNCTION private.dutstar_customer_deposit_request_v1", start);
  assert.ok(start >= 0 && end > start);
  const fn = migration.slice(start, end);
  assert.ok(fn.includes("SECURITY DEFINER"));
  assert.ok(fn.includes("SET search_path = ''"));
  assert.ok(fn.includes("p_actor_user_id IS DISTINCT FROM private.dutstar_current_clerk_user_id()"));
  assert.ok(fn.includes("pg_advisory_xact_lock"));
  assert.ok(fn.includes("transfer_access_granted"));
  assert.ok(fn.includes("transfers_enabled"));
  assert.ok(fn.includes("bank_restrictions"));
  assert.ok(fn.includes("Insufficient available balance"));
  assert.ok(fn.includes("'debit'"));
  assert.ok(fn.includes("'credit'"));
  assert.ok(fn.includes("LIABILITY_CUSTOMER_WALLET"));
  assert.ok(fn.includes("dutstar_ledger_posting_batches"));
  assert.ok(!fn.includes("UPDATE public.bank_wallets SET"));
});

test("customer deposit endpoint is PIN-protected and does not directly credit a wallet", () => {
  const start = worker.indexOf('url.pathname === "/api/bank/deposit-requests"');
  const end = worker.indexOf("// Read-only customer wallet capabilities", start);
  assert.ok(start >= 0 && end > start);
  const route = worker.slice(start, end);
  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("verifyAdminActorTransactionPin(env, claims.sub, pin)"));
  assert.ok(route.includes("private.dutstar_customer_deposit_request_v1"));
  const fnStart = migration.indexOf("CREATE OR REPLACE FUNCTION private.dutstar_customer_deposit_request_v1");
  const fn = migration.slice(fnStart, migration.indexOf("ALTER FUNCTION private.dutstar_customer_internal_transfer_v1", fnStart));
  assert.ok(fn.includes("vault_subscription_status"));
  assert.ok(fn.includes("bank_vault_admin_entitlements"));
  assert.ok(fn.includes("deposits_enabled"));
  assert.ok(fn.includes("pending_review"));
  assert.ok(fn.includes("request_status"));
  assert.ok(fn.includes("LEFT JOIN public.bank_sandbox_requests"));
  assert.ok(fn.includes("INSERT INTO public.bank_sandbox_requests"));
  assert.ok(!fn.includes("INSERT INTO public.bank_ledger_entries"));
  assert.ok(fn.includes("no wallet credit has been posted"));
});

test("internal money movement SQL functions are executable only by the customer API role", () => {
  assert.ok(migration.includes("REVOKE ALL ON FUNCTION private.dutstar_customer_internal_transfer_v1"));
  assert.ok(migration.includes("REVOKE ALL ON FUNCTION private.dutstar_customer_deposit_request_v1"));
  assert.ok(migration.includes("TO dutstar_api"));
  assert.ok(!migration.includes("GRANT EXECUTE") || migration.includes("TO dutstar_api"));
});

test("customer UI submits internal transfer and deposit requests to the Cloudflare API", () => {
  assert.ok(transferUi.includes("'/api/bank/internal-transfers'") || transferUi.includes('"/api/bank/internal-transfers"'));
  assert.ok(transferUi.includes("transactionPin"));
  assert.ok(transferUi.includes("recipient"));
  assert.ok(transferUi.includes("idempotencyKey"));
  assert.ok(transferUi.includes("This internal transfer is final once posted"));
  assert.ok(depositUi.includes("'/api/bank/deposit-requests'") || depositUi.includes('"/api/bank/deposit-requests"'));
  assert.ok(depositUi.includes("pending internal review"));
  assert.ok(depositUi.includes("No wallet credit is posted until approved"));
});


test("admin deposit queue and review are permission-gated and precede the admin catch-all", () => {
  const queueRoute = worker.indexOf('url.pathname === "/api/bank/admin/deposit-requests"');
  const reviewRoute = worker.indexOf("depositReviewMatch =");
  const catchAll = worker.indexOf('url.pathname.startsWith("/api/bank/admin/")');
  assert.ok(queueRoute >= 0 && reviewRoute > queueRoute && catchAll > reviewRoute);
  const routes = worker.slice(queueRoute, catchAll);
  assert.ok(routes.includes('adminHasPermission(authorization, "admin:funding:review")'));
  assert.ok(routes.includes("verifyAdminActorTransactionPin(env, claims.sub"));
  assert.ok(routes.includes("withAdminDepositQueueRead"));
  assert.ok(routes.includes("withAdminDepositReview"));
  assert.ok(routes.includes("body.confirmed !== true"));
});

test("admin deposit approval posts a balanced, audited credit and rejection posts none", () => {
  const queueStart = migration.indexOf("CREATE OR REPLACE FUNCTION private.dutstar_admin_deposit_queue_read_v1");
  const reviewStart = migration.indexOf("CREATE OR REPLACE FUNCTION private.dutstar_admin_review_deposit_v1");
  const reviewEnd = migration.indexOf("ALTER FUNCTION private.dutstar_admin_review_deposit_v1", reviewStart);
  assert.ok(queueStart >= 0 && reviewStart > queueStart && reviewEnd > reviewStart);
  const review = migration.slice(reviewStart, reviewEnd);
  assert.ok(review.includes("p_actor_role NOT IN ('super_administrator','finance_administrator')"));
  assert.ok(review.includes("FOR UPDATE OF s,t"));
  assert.ok(review.includes("An administrator cannot review their own deposit request"));
  assert.ok(review.includes("pending_review"));
  assert.ok(review.includes("UPDATE public.bank_sandbox_requests SET status='rejected'"));
  assert.ok(review.includes("UPDATE public.bank_transactions SET status='rejected'"));
  assert.ok(review.includes("LIABILITY_CUSTOMER_WALLET"));
  assert.ok(review.includes("EQUITY_ADMIN_ADJUSTMENT"));
  assert.ok(review.includes("'credit'"));
  assert.ok(review.includes("'debit'"));
  assert.ok(review.includes("dutstar_admin_financial_action_audit"));
  assert.ok(migration.includes("'deposit_rejected'"));
  assert.ok(review.includes("posting_type"));
  assert.ok(migration.includes("GRANT EXECUTE ON FUNCTION private.dutstar_admin_review_deposit_v1"));
});


test("admin-issued internal wallet credits use the audited credit function and require a verified PIN", () => {
  const start = worker.indexOf('url.pathname === "/api/bank/admin/funding"');
  const end = worker.indexOf('url.pathname.startsWith("/api/bank/admin/")', start);
  assert.ok(start >= 0 && end > start);
  const route = worker.slice(start, end);
  assert.ok(route.includes('adminHasPermission(authorization, "admin:credits:issue")'));
  assert.ok(route.includes("verifyAdminActorTransactionPin(env, claims.sub, transactionPin)"));
  assert.ok(route.includes("withAdminCreditIssue"));
  assert.ok(route.includes("ADMIN_FUNDING_LIMIT_EXCEEDED"));
  const adminUi = readFileSync(new URL("../../globus-bank/src/pages/admin-workspace.tsx", import.meta.url), "utf8");
  assert.ok(adminUi.includes("transactionPin: fundingPin"));
  assert.ok(adminUi.includes("fundingPin.length === 6"));
});
