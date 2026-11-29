import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workerSource = readFileSync(
  new URL("../../../workers/dutstar-bank-api/src/index.ts", import.meta.url),
  "utf8",
);

test("transaction PIN writer stores the same delimiter format the verifier parses", () => {
  assert.match(
    workerSource,
    /return "scrypt\\$" \+ salt\.toString\("hex"\) \+ "\$" \+ key\.toString\("hex"\);/,
  );
  assert.match(workerSource, /const parts = encodedHash\.split\("\$"\)/);
  assert.match(workerSource, /parts\.length === 3 && parts\[0\] === "scrypt"/);
});

test("transaction PIN verifier retains compatibility with earlier delimiter-free hashes", () => {
  assert.match(workerSource, /\^scrypt\[a-f0-9\]\{160\}\$/);
  assert.match(workerSource, /encodedHash\.slice\(6, 38\)/);
  assert.match(workerSource, /encodedHash\.slice\(38\)/);
  assert.match(workerSource, /timingSafeEqual\(actual, expected\)/);
});

test("transaction PIN hash parsing rejects malformed encodings", () => {
  assert.match(workerSource, /!\/\^\[a-f0-9\]\{32\}\$\/.test\(saltHex\)/);
  assert.match(workerSource, /!\/\^\[a-f0-9\]\{128\}\$\/.test\(keyHex\)/);
});
