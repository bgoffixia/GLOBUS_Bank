import { DurableObject } from "cloudflare:workers";

type RateLimitRequest = {
  scope?: unknown;
  limit?: unknown;
  windowSeconds?: unknown;
};

/**
 * Strongly consistent, per-network fixed-window limiter for unauthenticated
 * account-recovery and bearer-link endpoints. The Worker hashes the source IP
 * before selecting an object, so raw network addresses are never persisted.
 */
export class PublicApiRateLimiter extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
    }

    let input: RateLimitRequest;
    try { input = await request.json() as RateLimitRequest; }
    catch { return Response.json({ error: "INVALID_RATE_LIMIT_REQUEST" }, { status: 400 }); }

    const scope = typeof input.scope === "string" ? input.scope : "";
    const limit = input.limit;
    const windowSeconds = input.windowSeconds;
    if (!["customer-id-lookup", "transfer-inquiry"].includes(scope) ||
        !Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 100 ||
        !Number.isInteger(windowSeconds) || Number(windowSeconds) !== 900) {
      return Response.json({ error: "INVALID_RATE_LIMIT_REQUEST" }, { status: 400 });
    }

    const now = Date.now();
    const windowMs = Number(windowSeconds) * 1000;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS public_api_rate_limit_buckets (
        scope TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        request_count INTEGER NOT NULL
      )
    `);
    // Only two fixed scopes are accepted, so this removes expired state for
    // this IP without accumulating a row for every historical time window.
    this.ctx.storage.sql.exec(
      "DELETE FROM public_api_rate_limit_buckets WHERE window_start < ?",
      windowStart,
    );
    const rows = this.ctx.storage.sql.exec(
      `INSERT INTO public_api_rate_limit_buckets(scope, window_start, request_count)
       VALUES (?, ?, 1)
       ON CONFLICT(scope) DO UPDATE SET
         request_count = CASE
           WHEN public_api_rate_limit_buckets.window_start = excluded.window_start
             THEN public_api_rate_limit_buckets.request_count + 1
           ELSE 1
         END,
         window_start = excluded.window_start
       RETURNING request_count`,
      scope,
      windowStart,
    ).toArray() as Array<{ request_count: number }>;

    const count = Number(rows[0]?.request_count ?? 0);
    if (!Number.isInteger(count) || count < 1) {
      return Response.json({ error: "RATE_LIMIT_STORAGE_UNAVAILABLE" }, { status: 503 });
    }
    const allowed = count <= Number(limit);
    const retryAfterSeconds = allowed
      ? 0
      : Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
    await this.ctx.storage.setAlarm(windowStart + windowMs);
    return Response.json({ allowed, retryAfterSeconds }, {
      headers: { "cache-control": "no-store" },
    });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const currentWindowStart = Math.floor(now / 900_000) * 900_000;
    this.ctx.storage.sql.exec(
      "DELETE FROM public_api_rate_limit_buckets WHERE window_start < ?",
      currentWindowStart,
    );
    const rows = this.ctx.storage.sql.exec(
      "SELECT MIN(window_start + 900000) AS next_alarm FROM public_api_rate_limit_buckets",
    ).toArray() as Array<{ next_alarm: number | null }>;
    const nextAlarm = rows[0]?.next_alarm;
    if (typeof nextAlarm === "number" && Number.isFinite(nextAlarm)) {
      await this.ctx.storage.setAlarm(nextAlarm);
    }
  }
}
