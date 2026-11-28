import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  GetBankReceiptPreferencesResponse,
  UpdateBankReceiptPreferencesBody,
} from "@workspace/api-zod";

const migration = readFileSync(
  new URL("../../../lib/db/migrations/20261128_dutstar_receipt_preferences_full_catalog.sql", import.meta.url),
  "utf8",
);

const supportedTemplates = [
  "standard",
  "bank_payment",
  "transfer_journey",
  "transfer_ledger",
  "settlement_statement",
  "editorial_ledger",
  "transfer_ledger_columnar",
  "settlement_ledger",
  "reconciliation_statement",
  "settlement_timeline",
  "archival_statement",
] as const;

test("receipt preference API accepts each supported template", () => {
  for (const preferredTemplate of supportedTemplates) {
    const input = UpdateBankReceiptPreferencesBody.parse({ preferredTemplate });
    assert.equal(input.preferredTemplate, preferredTemplate);
    assert.deepEqual(
      GetBankReceiptPreferencesResponse.parse(input),
      { preferredTemplate },
    );
  }
});

test("receipt preference API rejects unknown layouts and malformed payloads", () => {
  assert.equal(
    UpdateBankReceiptPreferencesBody.safeParse({
      preferredTemplate: "untrusted-layout",
    }).success,
    false,
  );
  assert.equal(
    UpdateBankReceiptPreferencesBody.safeParse({ preferredTemplate: null })
      .success,
    false,
  );
  assert.equal(UpdateBankReceiptPreferencesBody.safeParse({}).success, false);
});

test("receipt catalog migration permits every API layout and grants only the preference columns", () => {
  for (const preferredTemplate of supportedTemplates) {
    assert.ok(migration.includes(`'${preferredTemplate}'`));
  }
  assert.ok(migration.includes("GRANT UPDATE (preferred_receipt_template, updated_at)"));
  assert.ok(migration.includes("ON public.bank_users TO dutstar_api"));
  assert.doesNotMatch(migration, /GRANT UPDATE ON public\\.bank_users TO dutstar_api/i);
});
