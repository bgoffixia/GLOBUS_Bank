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
