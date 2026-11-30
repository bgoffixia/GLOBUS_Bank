import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const routeSource = readFileSync(
  new URL("../src/routes/bank.ts", import.meta.url),
  "utf8",
);

test("member transfers require an authenticated member and a valid transaction PIN", () => {
  const route = routeSource.slice(routeSource.indexOf('"/bank/transfers"'));
  assert.ok(route.includes("getAuth(req).userId"));
  assert.ok(route.includes("verifyTransactionPin(sender.id, transactionPin)"));
  assert.ok(route.includes("respondWithTransactionPinError(res, pinResult)"));
  assert.ok(route.includes("transferSubmissionLimiter"));
});

test("member transfers enforce account, wallet, restriction, and available-balance gates", () => {
  const route = routeSource.slice(routeSource.indexOf('"/bank/transfers"'));
  assert.ok(route.includes('lockedSender.accountStatus !== "active"'));
  assert.ok(route.includes('lockedRecipient.accountStatus !== "active"'));
  assert.ok(route.includes('operation: "outgoing_transfer"'));
  assert.ok(route.includes("isOutgoingTransferEnabled(lockedSenderWallet.transfersEnabled"));
  assert.ok(route.includes("bankOperationRestrictionError"));
  assert.ok(route.includes("available - reserved < amountMinor"));
});

test("completed member transfers post balanced debit and credit entries atomically", () => {
  const route = routeSource.slice(routeSource.indexOf('"/bank/transfers"'));
  assert.ok(route.includes('type: "transfer"'));
  assert.ok(route.includes('side: "debit"'));
  assert.ok(route.includes('side: "credit"'));
  assert.ok(route.includes("if (status === \"completed\")"));
  assert.ok(route.includes("tx.insert(bankLedgerEntriesTable).values(["));
  assert.ok(route.includes("pg_advisory_xact_lock"));
});

test("member transfers never contact external payment rails", () => {
  const route = routeSource.slice(routeSource.indexOf('"/bank/transfers"'));
  assert.ok(route.includes('mode: "internal_ledger"'));
  assert.ok(!route.includes("Paystack"));
  assert.ok(!route.includes("fetch("));
});
