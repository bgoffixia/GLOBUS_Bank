export type ExchangeRateRow = {
  source_currency: string;
  destination_currency: string;
  rate: string | number;
  updated_at: string;
};

type FetchExchangeRatesOptions = {
  supabaseUrl: string;
  publishableKey: string;
  clerkSessionToken: string;
  fetcher?: typeof fetch;
};

/**
 * Calls only the read-only exchange-rate projection through Supabase PostgREST.
 * The Clerk JWT must already have been verified by the Worker and carry
 * role=authenticated. RLS remains the database authorization boundary.
 */
export async function fetchExchangeRatesFromSupabase(
  options: FetchExchangeRatesOptions,
): Promise<ExchangeRateRow[]> {
  const { supabaseUrl, publishableKey, clerkSessionToken } = options;
  if (!supabaseUrl || !publishableKey || !clerkSessionToken) {
    throw new Error("Supabase Data API configuration is incomplete");
  }

  const base = new URL(supabaseUrl);
  if (base.protocol !== "https:" || base.username || base.password) {
    throw new Error("Supabase URL must be an HTTPS origin");
  }

  const endpoint = new URL("/rest/v1/bank_exchange_rates", base.origin);
  endpoint.searchParams.set(
    "select",
    "source_currency,destination_currency,rate,updated_at",
  );
  endpoint.searchParams.set("order", "source_currency.asc,destination_currency.asc");

  const response = await (options.fetcher ?? fetch)(endpoint, {
    method: "GET",
    headers: {
      accept: "application/json",
      apikey: publishableKey,
      authorization: `Bearer ${clerkSessionToken}`,
    },
    redirect: "error",
  });
  if (!response.ok) {
    // Do not include response body, tokens, or provider details in thrown errors.
    throw new Error("Supabase exchange-rate request failed");
  }

  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error("Supabase exchange-rate response is invalid");
  }

  return payload.map((row: unknown) => {
    if (!row || typeof row !== "object") {
      throw new Error("Supabase exchange-rate row is invalid");
    }
    const value = row as Record<string, unknown>;
    if (
      typeof value.source_currency !== "string" ||
      typeof value.destination_currency !== "string" ||
      (typeof value.rate !== "string" && typeof value.rate !== "number") ||
      typeof value.updated_at !== "string"
    ) {
      throw new Error("Supabase exchange-rate row is invalid");
    }
    return {
      source_currency: value.source_currency,
      destination_currency: value.destination_currency,
      rate: value.rate,
      updated_at: value.updated_at,
    };
  });
}
