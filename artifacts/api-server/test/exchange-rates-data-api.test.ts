import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchExchangeRatesFromSupabase } from "../../../workers/dutstar-bank-api/src/exchange-rates-data-api";

const baseOptions = {
  supabaseUrl: "https://pqarxcnoarfjbyjymepe.supabase.co",
  publishableKey: "sb_publishable_test_key",
  clerkSessionToken: "verified-clerk-session-jwt",
};

test("exchange-rate adapter sends a fixed read-only projection with the Clerk JWT", async () => {
  let capturedUrl: URL | undefined;
  let capturedInit: RequestInit | undefined;
  const rows = [{
    source_currency: "NGN",
    destination_currency: "USD",
    rate: "0.00065",
    updated_at: "2026-11-29T10:00:00Z",
  }];

  const result = await fetchExchangeRatesFromSupabase({
    ...baseOptions,
    fetcher: async (input, init) => {
      capturedUrl = new URL(String(input));
      capturedInit = init;
      return Response.json(rows);
    },
  });

  assert.deepEqual(result, rows);
  assert.equal(capturedUrl?.pathname, "/rest/v1/bank_exchange_rates");
  assert.equal(
    capturedUrl?.searchParams.get("select"),
    "source_currency,destination_currency,rate,updated_at",
  );
  assert.equal(
    capturedUrl?.searchParams.get("order"),
    "source_currency.asc,destination_currency.asc",
  );
  assert.equal(capturedInit?.method, "GET");
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.get("apikey"), baseOptions.publishableKey);
  assert.equal(headers.get("authorization"), `Bearer ${baseOptions.clerkSessionToken}`);
});

test("exchange-rate adapter rejects non-HTTPS Supabase origins", async () => {
  await assert.rejects(
    fetchExchangeRatesFromSupabase({
      ...baseOptions,
      supabaseUrl: "http://pqarxcnoarfjbyjymepe.supabase.co",
      fetcher: async () => Response.json([]),
    }),
    /HTTPS origin/,
  );
});

test("exchange-rate adapter fails closed on Data API errors", async () => {
  await assert.rejects(
    fetchExchangeRatesFromSupabase({
      ...baseOptions,
      fetcher: async () => new Response("private provider details", { status: 401 }),
    }),
    /request failed/,
  );
});

test("exchange-rate adapter strips unrequested fields from the response", async () => {
  const result = await fetchExchangeRatesFromSupabase({
    ...baseOptions,
    fetcher: async () => Response.json([{
      source_currency: "NGN",
      destination_currency: "USD",
      rate: "0.00065",
      updated_at: "2026-11-29T10:00:00Z",
      account_number_encrypted: "must-not-pass",
    }]),
  });
  assert.deepEqual(Object.keys(result[0]).sort(), [
    "destination_currency",
    "rate",
    "source_currency",
    "updated_at",
  ]);
  assert.equal("account_number_encrypted" in result[0], false);
});

test("exchange-rate adapter rejects malformed rows", async () => {
  await assert.rejects(
    fetchExchangeRatesFromSupabase({
      ...baseOptions,
      fetcher: async () => Response.json([{
        source_currency: "NGN",
        destination_currency: "USD",
        rate: null,
        updated_at: "2026-11-29T10:00:00Z",
      }]),
    }),
    /row is invalid/,
  );
});

test("exchange-rate adapter refuses missing credentials", async () => {
  await assert.rejects(
    fetchExchangeRatesFromSupabase({
      ...baseOptions,
      clerkSessionToken: "",
      fetcher: async () => Response.json([]),
    }),
    /configuration is incomplete/,
  );
});
