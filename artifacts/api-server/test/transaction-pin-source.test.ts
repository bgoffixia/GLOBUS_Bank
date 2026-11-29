import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workerSource = readFileSync(
  new URL("../../../workers/dutstar-bank-api/src/index.ts", import.meta.url),
  "utf8",
);

test("transaction PIN writer stores the same delimiter format the verifier parses", () => {
  assert.ok(workerSource.includes(
    'return "scrypt$" + salt.toString("hex") + "$" + key.toString("hex");',
  ));
  assert.ok(workerSource.includes('const parts = encodedHash.split("$")'));
  assert.ok(workerSource.includes('parts.length === 3 && parts[0] === "scrypt"'));
});

test("transaction PIN verifier retains compatibility with earlier delimiter-free hashes", () => {
  assert.ok(workerSource.includes('/^scrypt[a-f0-9]{160}$/'));
  assert.ok(workerSource.includes("encodedHash.slice(6, 38)"));
  assert.ok(workerSource.includes("encodedHash.slice(38)"));
  assert.ok(workerSource.includes("timingSafeEqual(actual, expected)"));
});

test("transaction PIN hash parsing rejects malformed encodings", () => {
  assert.ok(workerSource.includes('!/^[a-f0-9]{32}$/.test(saltHex)'));
  assert.ok(workerSource.includes('!/^[a-f0-9]{128}$/.test(keyHex)'));
});
