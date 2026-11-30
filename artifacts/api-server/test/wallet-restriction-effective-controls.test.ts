import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workerSource = readFileSync(
  new URL("../../../workers/dutstar-bank-api/src/index.ts", import.meta.url),
  "utf8",
);

test("wallet controls combine stored admin gates with active account and wallet restrictions", () => {
  const start = workerSource.indexOf(
    'if (url.pathname === "/api/bank/wallet-controls" && request.method === "GET")',
  );
  const end = workerSource.indexOf(
    'if (url.pathname === "/api/bank/wallets" && request.method === "GET")',
    start,
  );
  assert.ok(start >= 0 && end > start);
  const route = workerSource.slice(start, end);

  assert.ok(route.includes("verifyClerkSession(request, env)"));
  assert.ok(route.includes("withCustomerRead(env, claims.sub"));
  assert.ok(route.includes("w.transfers_enabled AND w.status = 'active'"));
  assert.ok(route.includes("w.deposits_enabled AND w.status = 'active'"));
  assert.ok(route.includes("w.withdrawals_enabled AND w.status = 'active'"));
  assert.ok(route.includes("r.effective_at <= now()"));
  assert.ok(route.includes("r.expires_at IS NULL OR r.expires_at > now()"));
  assert.ok(route.includes("r.restriction_type IN ('suspend_user','read_only','restrict_outgoing_transfers')"));
  assert.ok(route.includes("r.restriction_type IN ('suspend_user','read_only','restrict_deposits')"));
  assert.ok(route.includes("r.restriction_type IN ('suspend_user','read_only','restrict_withdrawals')"));
  assert.ok(route.includes("r.restriction_type = 'freeze_wallet' AND r.wallet_id = w.id"));
  assert.ok(route.includes("WHERE user_id = $1"));
  assert.ok(route.includes("COALESCE(w.restriction_reason"));
  assert.ok(route.includes('return json({ error: "WALLET_CONTROLS_UNAVAILABLE" }, 503)'));

  // The status endpoint must never change persisted admin switches or wallet state.
  assert.ok(!/\b(?:INSERT|UPDATE|DELETE)\s+INTO?\s+public\.bank_wallets/i.test(route));
  assert.ok(!route.includes("SET transfers_enabled"));
  assert.ok(!route.includes("SET deposits_enabled"));
  assert.ok(!route.includes("SET withdrawals_enabled"));
});

test("wallet-control status is read-only while supported internal ledger routes enforce transactional guards", () => {
  const start = workerSource.indexOf(
    'if (url.pathname === "/api/bank/wallet-controls" && request.method === "GET")',
  );
  const end = workerSource.indexOf(
    'if (url.pathname === "/api/bank/wallets" && request.method === "GET")',
    start,
  );
  const route = workerSource.slice(start, end);
  assert.ok(workerSource.includes("internal transfer and deposit writes enforce"));
  assert.ok(workerSource.includes("private.dutstar_customer_internal_transfer_v1"));
  assert.ok(workerSource.includes("private.dutstar_customer_deposit_request_v1"));
  assert.ok(workerSource.includes('error: "BANKING_API_NOT_READY"'));
});
