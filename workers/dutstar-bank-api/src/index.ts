import { Client } from "pg";
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { fetchExchangeRatesFromSupabase } from "./exchange-rates-data-api";
import { PublicApiRateLimiter } from "./public-api-rate-limiter";
export { PublicApiRateLimiter };

export interface Env {
  APP_NAME: string;
  APP_ORIGIN: string;
  APP_ENV: string;
  AUTH_PROVIDER: string;
  DATABASE_PROVIDER: string;
  ASSETS?: Fetcher;
  DB?: Hyperdrive;
  PUBLIC_API_RATE_LIMITER?: DurableObjectNamespace;
  CLERK_JWKS_URL?: string;
  CLERK_ISSUER?: string;
  CLERK_SECRET_KEY?: string;
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  SUPABASE_EXCHANGE_RATES_ENABLED?: string;
  DUTSTAR_ADMIN_EMAILS?: string;
  // JSON map of normalized, already-allowlisted emails to restricted admin roles.
  // Omitted assignments remain super_administrator for backward compatibility.
  DUTSTAR_ADMIN_ROLE_MAP?: string;
  SESSION_SECRET?: string;
  DB_IDENTITY_HMAC_SECRET?: string;
  // Production signing context is enabled only after the matching Vault secret is provisioned.
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_WEBHOOK_SECRET?: string;
  RESEND_API_KEY?: string;
  // Cloudflare Secrets Store account-level binding; resolve with await .get() at point of use.
  BANK_DETAILS_ENCRYPTION_KEY?: { get(): Promise<string> };
  RESEND_FROM_EMAIL?: string;
  PRIVATE_FILES?: unknown;
  PUSH_VAPID_PUBLIC_KEY?: string;
  PUSH_VAPID_PRIVATE_KEY?: string;
  PUSH_VAPID_SUBJECT?: string;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

const VAULT_DEVICE_COOKIE = "dutstar_vault_device";
const VAULT_DEVICE_COOKIE_PATH = "/api/bank/vault";
const VAULT_DEVICE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

function jsonWithHeaders(body: unknown, status: number, headers: Record<string, string>): Response {
  const responseHeaders = new Headers(JSON_HEADERS);
  for (const [name, value] of Object.entries(headers)) responseHeaders.set(name, value);
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

function cookieValue(request: Request, name: string): string {
  const cookieHeader = request.headers.get("cookie") ?? "";
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      try { return decodeURIComponent(part.slice(separator + 1).trim()); }
      catch { return ""; }
    }
  }
  return "";
}

function vaultSessionCredential(request: Request): string {
  const header = request.headers.get("x-dutstar-vault-session") ?? "";
  const candidate = header || cookieValue(request, VAULT_DEVICE_COOKIE);
  return candidate.length >= 32 && candidate.length <= 128 ? candidate : "";
}

function vaultDeviceCookie(token: string | null): string {
  const value = token ? encodeURIComponent(token) : "";
  const maxAge = token ? VAULT_DEVICE_MAX_AGE_SECONDS : 0;
  return `${VAULT_DEVICE_COOKIE}=${value}; Max-Age=${maxAge}; Path=${VAULT_DEVICE_COOKIE_PATH}; Secure; HttpOnly; SameSite=Strict`;
}

async function vaultSessionTokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function vaultNoteKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`DUTSTAR_PRIVATE_VAULT_NOTES_V1:${secret}`),
  );
  return crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptVaultNote(note: string, userId: string, transactionId: string, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode(`${userId}:${transactionId}`);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    await vaultNoteKey(secret),
    new TextEncoder().encode(note),
  );
  return `v1:${bytesToBase64Url(iv)}:${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

async function decryptVaultNote(value: string, userId: string, transactionId: string, secret: string): Promise<string> {
  const parts = value.split(":");
  if (parts.length !== 3 || parts[0] !== "v1") throw new Error("Unsupported Vault note format");
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64UrlToBytes(parts[1]),
      additionalData: new TextEncoder().encode(`${userId}:${transactionId}`), tagLength: 128 },
    await vaultNoteKey(secret),
    base64UrlToBytes(parts[2]),
  );
  return new TextDecoder().decode(decrypted);
}


const BANK_ACCOUNT_AAD = new TextEncoder().encode("globus-bank-saved-account:v1");

async function bankDetailsCryptoKey(env: Env): Promise<CryptoKey> {
  if (!env.BANK_DETAILS_ENCRYPTION_KEY) {
    throw new Error("BANK_DETAILS_ENCRYPTION_KEY_UNAVAILABLE");
  }
  const encoded = (await env.BANK_DETAILS_ENCRYPTION_KEY.get()).trim();
  if (!encoded) throw new Error("BANK_DETAILS_ENCRYPTION_KEY_UNAVAILABLE");

  let raw: Uint8Array | null = null;
  if (/^[a-f0-9]{64}$/i.test(encoded)) {
    raw = Uint8Array.from(encoded.match(/.{2}/g)!.map((part) => parseInt(part, 16)));
  } else {
    try {
      const candidate = base64UrlToBytes(encoded);
      if (candidate.length === 32 && bytesToBase64Url(candidate) === encoded) raw = candidate;
    } catch { /* try standard base64 or legacy passphrase derivation */ }
    if (!raw) {
      try {
        const normalized = encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        const candidate = base64UrlToBytes(normalized);
        const standard = btoa(String.fromCharCode(...candidate));
        if (candidate.length === 32 && (standard === encoded || standard.replace(/=+$/, "") === encoded)) raw = candidate;
      } catch { /* try legacy passphrase derivation */ }
    }
  }
  if (!raw && new TextEncoder().encode(encoded).length >= 32) {
    const material = new Uint8Array(await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`globus-private-data-key:v1\0${encoded}`),
    ));
    raw = material;
  }
  if (!raw || raw.length !== 32) {
    raw?.fill(0);
    throw new Error("BANK_DETAILS_ENCRYPTION_KEY_INVALID");
  }
  try {
    return await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt"]);
  } finally {
    raw.fill(0);
  }
}

function normalizeBankAccountNumber(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Z0-9]{5,34}$/.test(normalized)) throw new Error("INVALID_BANK_ACCOUNT_NUMBER");
  return normalized;
}

async function encryptBankAccountNumber(value: string, env: Env): Promise<string> {
  const key = await bankDetailsCryptoKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: BANK_ACCOUNT_AAD, tagLength: 128 },
    key,
    new TextEncoder().encode(value),
  ));
  const tag = ciphertext.slice(ciphertext.length - 16);
  const body = ciphertext.slice(0, ciphertext.length - 16);
  return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(tag)}.${bytesToBase64Url(body)}`;
}


type ClerkClaims = {
  sub?: string;
  iss?: string;
  exp?: number;
  nbf?: number;
  sid?: string;
  azp?: string;
  fva?: number[];
  role?: string;
};

type JwkSet = { keys: JsonWebKey[] };
const jwksCache = new Map<string, { expiresAt: number; keys: JsonWebKey[] }>();

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function decodeJwtPart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T;
}

async function getClerkKeys(jwksUrl: string): Promise<JsonWebKey[]> {
  const now = Date.now();
  const cached = jwksCache.get(jwksUrl);
  if (cached && cached.expiresAt > now) return cached.keys;

  const response = await fetch(jwksUrl, {
    headers: { accept: "application/json" },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!response.ok) throw new Error("Clerk key service unavailable");

  const body = await response.json() as JwkSet;
  if (!Array.isArray(body.keys) || body.keys.length === 0) {
    throw new Error("Clerk signing keys unavailable");
  }
  jwksCache.set(jwksUrl, { keys: body.keys, expiresAt: now + 5 * 60_000 });
  return body.keys;
}

async function verifyClerkSession(request: Request, env: Env): Promise<ClerkClaims | null> {
  const requestHost = new URL(request.url).host;
  const reject = (reason: string, details: Record<string, unknown> = {}) => {
    // Never log the bearer token, session ID, Clerk user ID, email, or full claims.
    console.warn("DUTSTAR_CLERK_AUTH_REJECTED", { reason, requestHost, ...details });
    return null;
  };

  const authorization = request.headers.get("authorization");
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice(7).trim()
    : "";
  if (!token) return reject("missing_bearer_token");
  if (!env.CLERK_JWKS_URL || !env.CLERK_ISSUER) {
    return reject("clerk_verification_config_missing", {
      jwksConfigured: Boolean(env.CLERK_JWKS_URL),
      issuerConfigured: Boolean(env.CLERK_ISSUER),
    });
  }

  try {
    const parts = token.split(".");
    if (parts.length !== 3) return reject("malformed_jwt");

    const header = decodeJwtPart<{ alg?: string; kid?: string }>(parts[0]);
    const claims = decodeJwtPart<ClerkClaims>(parts[1]);
    if (header.alg !== "RS256" || !header.kid) {
      return reject("unsupported_jwt_header", { algorithm: header.alg ?? null, hasKeyId: Boolean(header.kid) });
    }

    const now = Math.floor(Date.now() / 1000);
    const configuredOrigin = new URL(env.APP_ORIGIN).origin;
    const configuredUrl = new URL(configuredOrigin);
    const alternateHost = configuredUrl.hostname.startsWith("www.")
      ? configuredUrl.hostname.slice(4)
      : `www.${configuredUrl.hostname}`;
    const allowedAuthorizedParties = new Set([
      configuredOrigin,
      `${configuredUrl.protocol}//${alternateHost}`,
    ]);

    if (claims.iss !== env.CLERK_ISSUER) {
      return reject("issuer_mismatch", {
        receivedIssuer: claims.iss ?? null,
        configuredIssuer: env.CLERK_ISSUER,
      });
    }
    if (typeof claims.azp !== "string" || !allowedAuthorizedParties.has(claims.azp)) {
      return reject("authorized_party_mismatch", {
        receivedAuthorizedParty: claims.azp ?? null,
        allowedAuthorizedParties: [...allowedAuthorizedParties],
      });
    }
    if (typeof claims.sub !== "string" || claims.sub.length === 0) return reject("subject_missing");
    if (typeof claims.exp !== "number" || claims.exp <= now) {
      return reject("token_expired_or_exp_missing", {
        hasExpiration: typeof claims.exp === "number",
        expired: typeof claims.exp === "number" ? claims.exp <= now : null,
      });
    }
    if (typeof claims.nbf === "number" && claims.nbf > now + 30) {
      return reject("token_not_yet_valid");
    }

    const keyData = (await getClerkKeys(env.CLERK_JWKS_URL))
      .find((key) => key.kid === header.kid && key.kty === "RSA");
    if (!keyData) return reject("signing_key_not_found", { keyId: header.kid });

    const publicKey = await crypto.subtle.importKey(
      "jwk",
      keyData,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      decodeBase64Url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    return valid ? claims : reject("signature_invalid", { keyId: header.kid });
  } catch (error) {
    return reject("verification_exception", {
      errorType: error instanceof Error ? error.name : "unknown",
    });
  }
}

/**
 * Read-only infrastructure check. Hyperdrive owns the reusable origin pool;
 * this invocation creates and closes its own pg client and only runs SELECT 1.
 */
async function checkDatabase(env: Env): Promise<boolean> {
  if (!env.DB) return false;
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
  });
  try {
    await client.connect();
    const result = await client.query<{ ok: number }>("SELECT 1 AS ok");
    return result.rows[0]?.ok === 1;
  } catch {
    return false;
  } finally {
    try {
      await client.end();
    } catch {
      // The connection may already have closed after a failed connect.
    }
  }
}


type DbClient = InstanceType<typeof Client>;

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").split("+").join("-").split("/").join("_");
}

/**
 * Signs the already-verified Clerk subject for PostgreSQL RLS.
 * The database reads the matching key from Supabase Vault. Never accept
 * a subject from request parameters or client-controlled identity headers.
 */
async function createDatabaseIdentityToken(clerkUserId: string, secret: string): Promise<string> {
  if (secret.length < 32) throw new Error("Database identity signing secret is invalid");
  const now = Math.floor(Date.now() / 1000);
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify({
    sub: clerkUserId,
    iat: now,
    exp: now + 90,
  })));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload),
  ));
  const signatureHex = Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${payload}.${signatureHex}`;
}


/**
 * Restricted admin read capability. The Worker performs Clerk session and
 * verified-primary-email allowlist checks before this helper is reachable.
 * The database role can execute only private.dutstar_admin_overview_v1(text).
 */
async function withAdminOverviewRead<T>(
  env: Env,
  userId: string | null,
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_read");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_overview_v1($1) AS payload",
      [userId],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Admin overview payload is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function withAdminWorkspaceRead<T>(
  env: Env,
  args: {
    kind: "users" | "accounts" | "transactions";
    search: string | null;
    status: string | null;
    currency: string | null;
    page: number;
    pageSize: number;
    customer: string | null;
    type: string | null;
    fromDate: string | null;
    toDate: string | null;
    minimumAmount: string | null;
    maximumAmount: string | null;
  },
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_read");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_workspace_read_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS payload",
      [args.kind,args.search,args.status,args.currency,args.page,args.pageSize,args.customer,args.type,
       args.fromDate,args.toDate,args.minimumAmount,args.maximumAmount],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Admin workspace payload is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function withAdminRestrictionsRead<T>(
  env: Env,
  args: { page: number; pageSize: number; type: string | null; status: string | null; search: string | null },
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_read");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_restrictions_read_v1($1,$2,$3,$4,$5) AS payload",
      [args.page, args.pageSize, args.type, args.status, args.search],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Admin restrictions payload is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function withAdminSupportRead<T>(
  env: Env, kind: "conversations" | "messages", args: unknown[],
): Promise<T | null> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({ connectionString: env.DB.connectionString, connectionTimeoutMillis: 5_000, query_timeout: 8_000 });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_read");
    const sql = kind === "conversations"
      ? "SELECT private.dutstar_admin_support_conversations_read_v1($1,$2) AS payload"
      : "SELECT private.dutstar_admin_support_messages_read_v1($1::uuid) AS payload";
    const result = await client.query<{ payload: T | null }>(sql,args);
    await client.query("COMMIT");
    inTransaction = false;
    return result.rows[0]?.payload ?? null;
  } catch (error) {
    if (inTransaction) { try { await client.query("ROLLBACK"); } catch { /* best effort */ } }
    throw error;
  } finally { try { await client.end(); } catch { /* best effort */ } }
}

async function withAdminSupportWrite<T>(
  env: Env, kind: "reply" | "markRead", args: unknown[],
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({ connectionString: env.DB.connectionString, connectionTimeoutMillis: 5_000, query_timeout: 12_000 });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_write");
    const sql = kind === "reply"
      ? "SELECT private.dutstar_admin_support_reply_v1($1,$2::uuid,$3) AS payload"
      : "SELECT private.dutstar_admin_support_mark_read_v1($1::uuid) AS payload";
    const result = await client.query<{ payload: T }>(sql,args);
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Admin support operation returned no result");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) { try { await client.query("ROLLBACK"); } catch { /* best effort */ } }
    throw error;
  } finally { try { await client.end(); } catch { /* best effort */ } }
}

async function withAdminLedgerRequestsRead<T>(env: Env, userId: string | null): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({ connectionString: env.DB.connectionString, connectionTimeoutMillis: 5_000, query_timeout: 8_000 });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_read");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_ledger_requests_read_v1($1) AS payload",
      [userId],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Admin ledger request queue is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) { try { await client.query("ROLLBACK"); } catch { /* best effort */ } }
    throw error;
  } finally { try { await client.end(); } catch { /* best effort */ } }
}

async function withAdminSettingsRead<T>(env: Env): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_read");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_settings_read_v1() AS payload",
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Admin settings payload is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function withAdminAuditLogsRead<T>(
  env: Env,
  args: { page: number; pageSize: number; action: string | null; search: string | null },
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_read");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_audit_logs_v1($1,$2,$3,$4) AS payload",
      [args.page,args.pageSize,args.action,args.search],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Admin audit log payload is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function withAdminCustomerDetailRead<T>(env: Env, userId: string): Promise<T | null> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_read");
    const result = await client.query<{ payload: T | null }>(
      "SELECT private.dutstar_admin_customer_detail_v1($1) AS payload",
      [userId],
    );
    await client.query("COMMIT");
    inTransaction = false;
    return result.rows[0]?.payload ?? null;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function withAdminCreditIssue<T>(
  env: Env,
  args: {
    actorUserId: string;
    actorEmail: string;
    actorRole: DutstarAdminRole;
    targetUserId: string;
    walletId: string;
    amountMinor: string;
    currency: string;
    reason: string;
    idempotencyKey: string;
  },
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 12_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_write");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_issue_admin_credit_v1($1,$2,$3,$4,$5::uuid,$6::bigint,$7::public.bank_currency_code,$8,$9) AS payload",
      [args.actorUserId,args.actorEmail,args.actorRole,args.targetUserId,args.walletId,
       args.amountMinor,args.currency,args.reason,args.idempotencyKey],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Admin credit posting result is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}



async function withAdminRestrictionMutation<T>(
  env: Env,
  args: {
    action: "create" | "remove";
    actorUserId: string;
    targetUserId: string | null;
    restrictionId: string | null;
    type: string | null;
    walletId: string | null;
    effectiveAt: string | null;
    expiresAt: string | null;
    reason: string;
  },
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({ connectionString: env.DB.connectionString, connectionTimeoutMillis: 5_000, query_timeout: 15_000 });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_write");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_restriction_mutation_v1($1,$2,$3,$4::uuid,$5,$6::uuid,$7::timestamptz,$8::timestamptz,$9) AS payload",
      [args.action,args.actorUserId,args.targetUserId,args.restrictionId,args.type,args.walletId,args.effectiveAt,args.expiresAt,args.reason],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Restriction mutation result is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) { try { await client.query("ROLLBACK"); } catch { /* best effort */ } }
    throw error;
  } finally { try { await client.end(); } catch { /* best effort */ } }
}

async function withAdminLedgerReview<T>(
  env: Env,
  args: { actorUserId: string; requestId: string; decision: "approve" | "reject"; reason: string },
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({ connectionString: env.DB.connectionString, connectionTimeoutMillis: 5_000, query_timeout: 12_000 });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_write");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_review_ledger_request_v1($1,$2::uuid,$3,$4) AS payload",
      [args.actorUserId,args.requestId,args.decision,args.reason],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Ledger review result is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) { try { await client.query("ROLLBACK"); } catch { /* best effort */ } }
    throw error;
  } finally { try { await client.end(); } catch { /* best effort */ } }
}

async function withAdminCustomerAccessUpdate<T>(
  env: Env,
  args: { actorUserId: string; targetUserId: string; testingModeDisabled: boolean; transferAccessGranted: boolean; supportAccessGranted: boolean; reason: string },
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({ connectionString: env.DB.connectionString, connectionTimeoutMillis: 5_000, query_timeout: 12_000 });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_write");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_admin_customer_access_update_v1($1,$2,$3,$4,$5,$6) AS payload",
      [args.actorUserId,args.targetUserId,args.testingModeDisabled,args.transferAccessGranted,args.supportAccessGranted,args.reason],
    );
    await client.query("COMMIT"); inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Customer access-control update result is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) { try { await client.query("ROLLBACK"); } catch { /* best effort */ } }
    throw error;
  } finally { try { await client.end(); } catch { /* best effort */ } }
}

async function verifyAdminActorTransactionPin(
  env: Env, actorUserId: string, pin: string,
): Promise<"valid" | "invalid" | "locked" | "not_configured" | "missing_user"> {
  return withCustomerWrite(env, actorUserId, async (client) => {
    const selected = await client.query(
      `SELECT transaction_pin_hash, transaction_pin_failed_attempts, transaction_pin_locked_until
         FROM public.bank_users WHERE id = $1 FOR UPDATE`, [actorUserId],
    );
    const row = selected.rows[0];
    if (!row) return "missing_user";
    if (!row.transaction_pin_hash) return "not_configured";
    if (row.transaction_pin_locked_until && new Date(row.transaction_pin_locked_until).getTime() > Date.now()) return "locked";
    const valid = await matchesTransactionPin(pin, String(row.transaction_pin_hash));
    if (!valid) {
      const attempts = Number(row.transaction_pin_failed_attempts ?? 0) + 1;
      const locked = attempts >= TRANSACTION_PIN_MAX_FAILURES;
      await client.query(
        `UPDATE public.bank_users SET transaction_pin_failed_attempts=$2,
          transaction_pin_locked_until=$3, updated_at=now() WHERE id=$1`,
        [actorUserId, locked ? 0 : attempts, locked ? new Date(Date.now() + TRANSACTION_PIN_LOCK_MS) : null],
      );
      return locked ? "locked" : "invalid";
    }
    await client.query(
      `UPDATE public.bank_users SET transaction_pin_failed_attempts=0,
        transaction_pin_locked_until=NULL, updated_at=now() WHERE id=$1`, [actorUserId],
    );
    return "valid";
  });
}

async function withAdminErasureAction<T>(
  env: Env,
  args: { action: "request" | "approve" | "set_hold" | "release_hold" | "list"; actorUserId: string; actorEmail: string; targetUserId?: string; requestId?: string; reason?: string },
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 12_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_admin_write");
    const result = await client.query<{ payload: T }>(
      "SELECT private.dutstar_customer_erasure_action_v1($1,$2,$3,$4,$5,$6::uuid) AS payload",
      [args.action,args.actorUserId,args.actorEmail,args.targetUserId ?? null,args.reason ?? null,args.requestId ?? null],
    );
    await client.query("COMMIT");
    inTransaction = false;
    if (!result.rows[0]?.payload) throw new Error("Customer erasure workflow result is unavailable");
    return result.rows[0].payload;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function withCustomerRead<T>(
  env: Env,
  clerkUserId: string,
  work: (client: DbClient) => Promise<T>,
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_api");
    await client.query(
      "SELECT set_config('app.clerk_user_id', $1, true)",
      [clerkUserId],
    );
    if (!env.DB_IDENTITY_HMAC_SECRET) throw new Error("Database identity signing is not configured");
    const identityToken = await createDatabaseIdentityToken(clerkUserId, env.DB_IDENTITY_HMAC_SECRET);
    await client.query("SELECT set_config('app.dutstar_identity_token', $1, true)", [identityToken]);
    const result = await work(client);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}


/**
 * Public, unauthenticated compatibility endpoints may call only fixed-purpose
 * SECURITY DEFINER functions. The dutstar_api role receives EXECUTE on those
 * functions, never direct access to the private inquiry-link table.
 */
async function withPublicFunction<T>(
  env: Env,
  readOnly: boolean,
  work: (client: DbClient) => Promise<T>,
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_api");
    const result = await work(client);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function enforcePublicApiRateLimit(
  request: Request,
  env: Env,
  scope: "customer-id-lookup" | "transfer-inquiry",
  limit: number,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const ipAddress = request.headers.get("cf-connecting-ip")?.trim() ?? "";
  if (!ipAddress || !env.PUBLIC_API_RATE_LIMITER) {
    throw new Error("Public API rate limiter is not configured");
  }
  // Hash the network address before using it as a Durable Object identifier.
  const key = await vaultSessionTokenHash(`DUTSTAR_PUBLIC_API_RATE_V1:${ipAddress}`);
  const stub = env.PUBLIC_API_RATE_LIMITER.get(env.PUBLIC_API_RATE_LIMITER.idFromName(key));
  const response = await stub.fetch("https://dutstar-rate-limit.internal/check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope, limit, windowSeconds: 900 }),
  });
  if (!response.ok) throw new Error("Public API rate limiter failed");
  const result = await response.json() as { allowed?: unknown; retryAfterSeconds?: unknown };
  if (typeof result.allowed !== "boolean" || typeof result.retryAfterSeconds !== "number") {
    throw new Error("Public API rate limiter returned an invalid response");
  }
  return { allowed: result.allowed, retryAfterSeconds: result.retryAfterSeconds };
}

function publicRateLimitResponse(retryAfterSeconds: number, message: string): Response {
  return jsonWithHeaders(
    { error: "RATE_LIMITED", message },
    429,
    { "retry-after": String(Math.max(1, retryAfterSeconds)), "cache-control": "no-store" },
  );
}

const TRANSACTION_PIN_KEY_LENGTH = 64;
const TRANSACTION_PIN_MAX_FAILURES = 5;
const TRANSACTION_PIN_LOCK_MS = 15 * 60 * 1000;

function deriveTransactionPinKey(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(pin, salt, TRANSACTION_PIN_KEY_LENGTH, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
}

async function hashTransactionPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await deriveTransactionPinKey(pin, salt);
  // Use an unambiguous, versioned delimiter format for newly stored hashes.
  return "scrypt$" + salt.toString("hex") + "$" + key.toString("hex");
}

async function matchesTransactionPin(pin: string, encodedHash: string): Promise<boolean> {
  const parts = encodedHash.split("$");
  let saltHex: string;
  let keyHex: string;

  if (parts.length === 3 && parts[0] === "scrypt") {
    // Canonical format written by the current implementation.
    [, saltHex, keyHex] = parts;
  } else if (/^scrypt[a-f0-9]{160}$/.test(encodedHash)) {
    // Backward compatibility for hashes written by the earlier delimiter-free format.
    saltHex = encodedHash.slice(6, 38);
    keyHex = encodedHash.slice(38);
  } else {
    return false;
  }

  if (!/^[a-f0-9]{32}$/.test(saltHex) || !/^[a-f0-9]{128}$/.test(keyHex)) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = await deriveTransactionPinKey(pin, Buffer.from(saltHex, "hex"));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const MAX_SUPPORTED_MINOR_AMOUNT = 9_223_372_036_854_775_807n;

function isValidMinorAmount(value: string, allowZero = true): boolean {
  if (!/^\d{1,19}$/.test(value)) return false;
  const amount = BigInt(value);
  return amount <= MAX_SUPPORTED_MINOR_AMOUNT && (allowZero || amount > 0n);
}

function moneyMinor(value: string | number | bigint | null | undefined): string {
  const amount = BigInt(value ?? 0);
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  return `${negative ? "-" : ""}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, "0")}`;
}

function transactionPayload(row: Record<string, unknown>, viewerId: string) {
  const rawType = String(row.type);
  const type = rawType === "transfer"
    ? (row.to_user_id === viewerId ? "transfer_in" : "transfer_out")
    : rawType === "sandbox_credit" ? "simulation_credit"
    : rawType === "admin_funding" && row.from_user_id === viewerId ? "admin_debit"
    : rawType;
  const legacyExternal = rawType === "external_transfer" || rawType === "external_transfer_in";
  return {
    id: row.id,
    reference: row.reference,
    type,
    status: row.status,
    receiptTemplate: row.receipt_template ?? "standard",
    currency: row.currency,
    amount: moneyMinor(row.amount_minor as string),
    fee: moneyMinor(row.fee_minor as string),
    counterparty: legacyExternal ? "Internal ledger" : row.counterparty ?? null,
    description: legacyExternal ? "Prior internal ledger entry" : String(row.description ?? ""),
    mode: "internal_ledger",
    transactionDate: row.transaction_date ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

async function withCustomerWrite<T>(
  env: Env,
  clerkUserId: string,
  work: (client: DbClient) => Promise<T>,
): Promise<T> {
  if (!env.DB) throw new Error("Database is not configured");
  const client = new Client({
    connectionString: env.DB.connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 8_000,
  });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SET LOCAL ROLE dutstar_api");
    await client.query("SELECT set_config('app.clerk_user_id', $1, true)", [clerkUserId]);
    if (!env.DB_IDENTITY_HMAC_SECRET) throw new Error("Database identity signing is not configured");
    const identityToken = await createDatabaseIdentityToken(clerkUserId, env.DB_IDENTITY_HMAC_SECRET);
    await client.query("SELECT set_config('app.dutstar_identity_token', $1, true)", [identityToken]);
    const result = await work(client);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) {
      try { await client.query("ROLLBACK"); } catch { /* connection may be closed */ }
    }
    throw error;
  } finally {
    try { await client.end(); } catch { /* close best-effort */ }
  }
}

async function hasActiveVaultSessionForClient(
  client: DbClient, clerkUserId: string, tokenHash: string,
): Promise<boolean> {
  const result = await client.query(
    `SELECT 1
       FROM public.bank_vault_sessions s
       JOIN public.bank_users u ON u.id=s.user_id
      WHERE s.user_id=$1 AND s.token_hash=$2 AND s.expires_at > now()
        AND ((u.vault_subscription_status='active'
              AND u.vault_subscription_expires_at > now())
          OR EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
                      WHERE e.user_id=$1 AND (e.expires_at IS NULL OR e.expires_at > now())))
      LIMIT 1`,
    [clerkUserId,tokenHash],
  );
  return result.rowCount === 1;
}

async function hasActiveVaultSession(env: Env, clerkUserId: string, token: string): Promise<boolean> {
  if (!token || !env.SESSION_SECRET) return false;
  const tokenHash = await vaultSessionTokenHash(token);
  return withCustomerRead(env, clerkUserId, async (client) => {
    const result = await client.query(
      `SELECT 1
         FROM public.bank_vault_sessions s
         JOIN public.bank_users u ON u.id=s.user_id
        WHERE s.user_id=$1 AND s.token_hash=$2 AND s.expires_at > now()
          AND ((u.vault_subscription_status='active'
                AND u.vault_subscription_expires_at > now())
            OR EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
                        WHERE e.user_id=$1 AND (e.expires_at IS NULL OR e.expires_at > now())))
        LIMIT 1`,
      [clerkUserId,tokenHash],
    );
    return result.rowCount === 1;
  });
}

async function customerProfile(client: DbClient, clerkUserId: string) {
  const result = await client.query(
    `SELECT id, email, customer_id, first_name, last_name, address, phone,
            country, date_of_birth, city_of_origin, occupation,
            profile_setup_completed_at, transfer_access_granted,
            (transaction_pin_hash IS NOT NULL) AS transaction_pin_configured,
            account_status, admin_account_tier, testing_mode_disabled,
            vault_subscription_status, vault_subscription_expires_at,
            EXISTS (
              SELECT 1 FROM public.bank_vault_admin_entitlements grant_row
               WHERE grant_row.user_id = bank_users.id
                 AND (grant_row.expires_at IS NULL OR grant_row.expires_at > now())
            ) AS vault_admin_grant_active,
            created_at,
            ARRAY(SELECT x.restriction_type FROM public.bank_restrictions x WHERE x.user_id = bank_users.id AND x.wallet_id IS NULL AND x.status = 'active' AND x.effective_at <= now() AND (x.expires_at IS NULL OR x.expires_at > now())) AS active_restrictions
       FROM public.bank_users
      WHERE id = $1
      LIMIT 1`,
    [clerkUserId],
  );
  return result.rows[0] ?? null;
}

async function ensureCustomerWallets(env: Env, clerkUserId: string): Promise<void> {
  // Idempotently create the supported customer wallets for both new and
  // existing verified customers. Existing wallet IDs, balances and statuses
  // are preserved by the unique (user_id, currency) conflict guard.
  await withCustomerWrite(env, clerkUserId, (client) => client.query(
    `INSERT INTO public.bank_wallets (user_id, currency)
     VALUES ($1, 'USD'), ($1, 'EUR'), ($1, 'GBP'), ($1, 'CAD')
     ON CONFLICT (user_id, currency) DO NOTHING`,
    [clerkUserId],
  ));
}

async function customerWallets(client: DbClient, clerkUserId: string) {
  const result = await client.query(
    `SELECT w.id, w.currency,
            CASE WHEN w.status = 'restricted' OR COALESCE(r.frozen, false)
                 THEN 'restricted' ELSE 'active' END AS status,
            (COALESCE(l.balance_minor, 0) - COALESCE(p.reserved_minor, 0))::text AS available_minor,
            COALESCE(p.pending_minor, 0)::text AS pending_minor,
            COALESCE(p.reserved_minor, 0)::text AS reserved_minor
       FROM public.bank_wallets w
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(CASE WHEN side = 'credit' THEN amount_minor ELSE -amount_minor END), 0) AS balance_minor
           FROM public.bank_ledger_entries WHERE wallet_id = w.id
       ) l ON true
       LEFT JOIN LATERAL (
         SELECT
           COALESCE(SUM(CASE WHEN q.type = 'deposit' AND t.to_wallet_id = w.id
                             AND q.status IN ('pending_review','pending_provider_setup')
                             THEN q.amount_minor ELSE 0 END), 0) AS pending_minor,
           COALESCE(SUM(CASE WHEN q.type = 'withdrawal' AND t.from_wallet_id = w.id
                             AND q.status IN ('pending_review','pending_provider_setup')
                             THEN q.amount_minor ELSE 0 END), 0) AS reserved_minor
         FROM public.bank_sandbox_requests q
         JOIN public.bank_transactions t ON t.id = q.transaction_id
         WHERE q.user_id = $1
       ) p ON true
       LEFT JOIN LATERAL (
         SELECT EXISTS (
           SELECT 1 FROM public.bank_restrictions x
            WHERE x.user_id = $1 AND x.wallet_id = w.id
              AND x.restriction_type = 'freeze_wallet' AND x.status = 'active'
              AND x.effective_at <= now()
              AND (x.expires_at IS NULL OR x.expires_at > now())
         ) AS frozen
       ) r ON true
      WHERE w.user_id = $1
      ORDER BY w.currency`,
    [clerkUserId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    currency: row.currency,
    available: moneyMinor(row.available_minor),
    pending: moneyMinor(row.pending_minor),
    reserved: moneyMinor(row.reserved_minor),
    status: row.status,
  }));
}

async function customerTransactions(
  client: DbClient,
  clerkUserId: string,
  url: URL,
  limit: number,
) {
  const conditions = ["(from_user_id = $1 OR to_user_id = $1 OR initiated_by_user_id = $1)"];
  const values: unknown[] = [clerkUserId];
  const currency = url.searchParams.get("currency");
  const status = url.searchParams.get("status");
  const search = url.searchParams.get("search")?.trim();
  if (currency && ["USD","EUR","GBP","CAD"].includes(currency)) {
    values.push(currency);
    conditions.push(`currency = $${values.length}`);
  }
  if (status && ["completed","pending","failed","rejected","reversed"].includes(status)) {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }
  if (search) {
    values.push(`%${search.slice(0, 80)}%`);
    conditions.push(`(reference ILIKE $${values.length} OR counterparty ILIKE $${values.length} OR description ILIKE $${values.length})`);
  }
  values.push(limit);
  const result = await client.query(
    `SELECT id, reference, type, status, receipt_template, currency,
            amount_minor::text, fee_minor::text, from_user_id, to_user_id,
            counterparty, description, transaction_date, created_at
       FROM public.bank_transactions
      WHERE ${conditions.join(" AND ")}
      ORDER BY created_at DESC
      LIMIT $${values.length}`,
    values,
  );
  return result.rows.map((row) => transactionPayload(row, clerkUserId));
}


type ClerkUserIdentity = {
  first_name?: string | null;
  last_name?: string | null;
  primary_email_address_id?: string | null;
  email_addresses?: Array<{
    id?: string;
    email_address?: string;
    verification?: { status?: string | null };
  }>;
};

async function getVerifiedClerkIdentity(
  userId: string,
  env: Env,
): Promise<{ email: string; firstName: string; lastName: string } | null> {
  if (!env.CLERK_SECRET_KEY) throw new Error("Clerk backend identity verification is not configured");
  const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
    headers: {
      authorization: `Bearer ${env.CLERK_SECRET_KEY}`,
      accept: "application/json",
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Clerk identity lookup failed");
  const identity = await response.json() as ClerkUserIdentity;
  const primary = identity.email_addresses?.find(
    (email) => email.id === identity.primary_email_address_id,
  );
  if (!primary || primary.verification?.status !== "verified" ||
      typeof primary.email_address !== "string") return null;
  return {
    email: primary.email_address.trim().toLowerCase(),
    firstName: typeof identity.first_name === "string" ? identity.first_name.trim() : "",
    lastName: typeof identity.last_name === "string" ? identity.last_name.trim() : "",
  };
}

async function getAllowlistedAdminEmail(
  userId: string,
  env: Env,
): Promise<string | null> {
  if (!env.CLERK_SECRET_KEY) throw new Error("Clerk backend identity verification is not configured");
  const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
    headers: {
      authorization: `Bearer ${env.CLERK_SECRET_KEY}`,
      accept: "application/json",
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Clerk identity lookup failed");
  const identity = await response.json() as ClerkUserIdentity;
  const primary = identity.email_addresses?.find(
    (email) => email.id === identity.primary_email_address_id,
  );
  if (!primary || primary.verification?.status !== "verified" ||
      typeof primary.email_address !== "string") return null;
  const allowed = new Set(
    (env.DUTSTAR_ADMIN_EMAILS || "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
  const normalized = primary.email_address.trim().toLowerCase();
  return allowed.has(normalized) ? normalized : null;
}
type DutstarAdminRole =
  | "super_administrator"
  | "operations_administrator"
  | "finance_administrator"
  | "customer_support_administrator"
  | "security_administrator"
  | "vault_administrator";

const DUTSTAR_ADMIN_ROLE_PERMISSIONS: Record<DutstarAdminRole, readonly string[]> = {
  super_administrator: [
    "admin:overview:read", "admin:audit:read", "admin:restrictions:read",
    "admin:restrictions:write", "admin:customers:read", "admin:customers:write",
    "admin:customers:erase:read", "admin:customers:erase:request", "admin:customers:erase:approve",
    "admin:accounts:read", "admin:accounts:write", "admin:transactions:read",
    "admin:transactions:write", "admin:credits:issue", "admin:funding:review",
    "admin:settings:read", "admin:settings:write", "admin:support:read",
    "admin:support:write", "admin:vault:read", "admin:vault:write",
    "admin:roles:read", "admin:roles:write", "admin:security:read",
    "admin:security:write",
  ],
  operations_administrator: [
    "admin:overview:read", "admin:customers:read", "admin:accounts:read",
    "admin:accounts:write", "admin:restrictions:read", "admin:restrictions:write",
    "admin:support:read", "admin:support:write",
  ],
  finance_administrator: [
    "admin:overview:read", "admin:accounts:read", "admin:transactions:read",
    "admin:transactions:write", "admin:credits:issue", "admin:funding:review",
  ],
  customer_support_administrator: [
    "admin:customers:read", "admin:support:read", "admin:support:write",
    "admin:restrictions:read",
  ],
  security_administrator: [
    "admin:audit:read", "admin:restrictions:read", "admin:restrictions:write",
    "admin:security:read", "admin:security:write", "admin:customers:read",
    "admin:customers:erase:read", "admin:customers:erase:request",
  ],
  vault_administrator: [
    "admin:customers:read", "admin:vault:read", "admin:vault:write",
  ],
};

async function getAdminAuthorization(
  userId: string,
  env: Env,
): Promise<{ email: string; role: DutstarAdminRole; permissions: readonly string[] } | null> {
  const email = await getAllowlistedAdminEmail(userId, env);
  if (!email) return null;

  let assignments: Record<string, unknown> = {};
  if (env.DUTSTAR_ADMIN_ROLE_MAP?.trim()) {
    let parsed: unknown;
    try { parsed = JSON.parse(env.DUTSTAR_ADMIN_ROLE_MAP); }
    catch { throw new Error("DUTSTAR_ADMIN_ROLE_MAP must be valid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("DUTSTAR_ADMIN_ROLE_MAP must be a JSON object");
    }
    assignments = parsed as Record<string, unknown>;
  }
  const assigned = assignments[email];
  const allowedRoles: DutstarAdminRole[] = [
    "super_administrator",
    "operations_administrator",
    "finance_administrator",
    "customer_support_administrator",
    "security_administrator",
    "vault_administrator",
  ];
  if (assigned !== undefined && !allowedRoles.includes(assigned as DutstarAdminRole)) {
    throw new Error("Unknown DUTSTAR administrator role");
  }
  const role = (assigned ?? "super_administrator") as DutstarAdminRole;
  return { email, role, permissions: DUTSTAR_ADMIN_ROLE_PERMISSIONS[role] };
}

function adminHasPermission(
  authorization: { permissions: readonly string[] },
  permission: string,
): boolean {
  return authorization.permissions.includes(permission);
}



async function encryptPushSubscription(userId:string,endpointHash:string,value:string,env:Env):Promise<string>{
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const aad=new TextEncoder().encode("dutstar-push-subscription:v1:"+userId+":"+endpointHash);
  const encrypted=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad,tagLength:128},await bankDetailsCryptoKey(env),new TextEncoder().encode(value)));
  return "v1."+bytesToBase64Url(iv)+"."+bytesToBase64Url(encrypted);
}
async function decryptPushSubscription(userId:string,endpointHash:string,value:string,env:Env):Promise<string>{
  const parts=value.split(".");
  if(parts.length!==3||parts[0]!=="v1")throw new Error("Unsupported push subscription encryption");
  const aad=new TextEncoder().encode("dutstar-push-subscription:v1:"+userId+":"+endpointHash);
  const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:base64UrlToBytes(parts[1]),additionalData:aad,tagLength:128},await bankDetailsCryptoKey(env),base64UrlToBytes(parts[2]));
  return new TextDecoder().decode(plain);
}
async function sendPushWakeup(endpoint:string,env:Env):Promise<number>{
  const publicKey=env.PUSH_VAPID_PUBLIC_KEY??"",privateKey=env.PUSH_VAPID_PRIVATE_KEY??"",subject=env.PUSH_VAPID_SUBJECT??"";
  if(!publicKey||!privateKey||!subject)throw new Error("PUSH_DELIVERY_NOT_CONFIGURED");
  const publicBytes=base64UrlToBytes(publicKey),privateBytes=base64UrlToBytes(privateKey);
  if(publicBytes.length!==65||publicBytes[0]!==4||privateBytes.length!==32||
     !(subject.startsWith("mailto:")||subject.startsWith("https://")))throw new Error("Invalid VAPID configuration");
  const origin=new URL(endpoint);
  if(origin.protocol!=="https:")throw new Error("Invalid push endpoint");
  const x=bytesToBase64Url(publicBytes.slice(1,33)),y=bytesToBase64Url(publicBytes.slice(33,65)),d=bytesToBase64Url(privateBytes);
  const key=await crypto.subtle.importKey("jwk",{kty:"EC",crv:"P-256",x,y,d,ext:true},{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  const b64=(v:string)=>bytesToBase64Url(new TextEncoder().encode(v));
  const header=b64(JSON.stringify({typ:"JWT",alg:"ES256"}));
  const claims=b64(JSON.stringify({aud:origin.origin,exp:Math.floor(Date.now()/1000)+43200,sub:subject}));
  const unsigned=header+"."+claims;
  const signature=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,new TextEncoder().encode(unsigned));
  const jwt=unsigned+"."+bytesToBase64Url(new Uint8Array(signature));
  const response=await fetch(endpoint,{method:"POST",headers:{
    "Authorization":"vapid t="+jwt+", k="+publicKey,"TTL":"60","Urgency":"low",
    "Content-Type":"application/octet-stream"
  },body:new Uint8Array(0)});
  return response.status;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if ((url.pathname === "/health" || url.pathname === "/api/healthz") && request.method === "GET") {
      const databaseConnected = await checkDatabase(env);
      const checks = {
        staticAssets: Boolean(env.ASSETS),
        hyperdriveBinding: Boolean(env.DB),
        databaseConnection: databaseConnected,
        clerkJwksConfigured: Boolean(env.CLERK_JWKS_URL && env.CLERK_ISSUER),
        bankingApi: Boolean(env.DB && databaseConnected && env.CLERK_JWKS_URL && env.CLERK_ISSUER),
        paystackSubscriptions: Boolean(env.PAYSTACK_SECRET_KEY && (env.PAYSTACK_WEBHOOK_SECRET || env.PAYSTACK_SECRET_KEY)),
        privateFileStorage: Boolean(env.PRIVATE_FILES),
        emailDelivery: Boolean(env.RESEND_API_KEY),
      };
      const ready = checks.staticAssets
        && checks.hyperdriveBinding
        && checks.databaseConnection
        && checks.clerkJwksConfigured;
      return json({
        service: env.APP_NAME,
        origin: env.APP_ORIGIN,
        environment: env.APP_ENV,
        authProvider: env.AUTH_PROVIDER,
        databaseProvider: env.DATABASE_PROVIDER,
        status: ready ? "infrastructure_configured" : "setup_required",
        checks,
      }, ready ? 200 : 503);
    }

    // A minimal identity probe: validates Clerk's signature and core claims.
    // It deliberately does not query customer records or grant banking access.
    if (url.pathname === "/api/session" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims) return json({ error: "UNAUTHENTICATED" }, 401);
      return json({
        authenticated: true,
        userId: claims.sub,
        sessionId: claims.sid ?? null,
      });
    }



    // Public sign-in recovery lookup. The fixed-purpose database function returns
    // only the email for an exact seven-character Customer ID; no table access
    // or customer identity context is granted to this unauthenticated route.
    if (url.pathname === "/api/bank/customer-id/lookup" && request.method === "POST") {
      let rate: { allowed: boolean; retryAfterSeconds: number };
      try {
        rate = await enforcePublicApiRateLimit(request, env, "customer-id-lookup", 8);
      } catch {
        return json({ error: "CUSTOMER_LOOKUP_UNAVAILABLE" }, 503);
      }
      if (!rate.allowed) {
        return publicRateLimitResponse(rate.retryAfterSeconds, "Too many lookup attempts. Try again later.");
      }
      const contentLength = Number(request.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > 2048) {
        return json({ error: "INVALID_CUSTOMER_ID" }, 400);
      }
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_CUSTOMER_ID" }, 400); }
      const customerId = typeof body?.customerId === "string" ? body.customerId.trim().toUpperCase() : "";
      if (!/^[A-Z0-9]{7}$/.test(customerId)) {
        return json({ error: "Enter a valid seven-character Customer ID." }, 400);
      }
      try {
        const result = await withPublicFunction(env, true, (client) => client.query<{ email: string | null }>(
          "SELECT private.dutstar_public_customer_email_lookup_v1($1) AS email",
          [customerId],
        ));
        const email = result.rows[0]?.email;
        if (!email) return json({ error: "Customer ID or password could not be verified." }, 404);
        return json({ email });
      } catch {
        return json({ error: "CUSTOMER_LOOKUP_UNAVAILABLE" }, 503);
      }
    }

    // Recipient inquiry links are public bearer credentials. Only their SHA-256
    // hashes reach the database; the narrow SQL functions validate expiry,
    // revocation, conversation ownership and the transfer reference atomically.
    const inquiryPathMatch = url.pathname.match(
      /^\/api\/bank\/transfer-inquiries\/([^/]+)(?:\/messages)?$/,
    );
    if (inquiryPathMatch && (request.method === "GET" || request.method === "POST")) {
      const token = inquiryPathMatch[1];
      const isMessage = url.pathname.endsWith("/messages");
      if (!/^[A-Za-z0-9_-]{40,100}$/.test(token) || (isMessage && request.method !== "POST") ||
          (!isMessage && request.method !== "GET")) {
        return json({ error: "This inquiry link is invalid or expired." }, 404);
      }
      let rate: { allowed: boolean; retryAfterSeconds: number };
      try {
        rate = await enforcePublicApiRateLimit(request, env, "transfer-inquiry", 12);
      } catch {
        return json({ error: "TRANSFER_INQUIRY_UNAVAILABLE" }, 503);
      }
      if (!rate.allowed) {
        return publicRateLimitResponse(rate.retryAfterSeconds, "Too many inquiry attempts. Try again later.");
      }
      const tokenHash = await vaultSessionTokenHash(token);
      if (!isMessage) {
        try {
          const result = await withPublicFunction(env, true, (client) => client.query<{ transfer_reference: string | null }>(
            "SELECT private.dutstar_public_transfer_inquiry_read_v1($1) AS transfer_reference",
            [tokenHash],
          ));
          const reference = result.rows[0]?.transfer_reference;
          if (!reference) return json({ error: "This inquiry link is invalid or expired." }, 404);
          return json({ valid: true, transferReference: reference });
        } catch {
          return json({ error: "TRANSFER_INQUIRY_UNAVAILABLE" }, 503);
        }
      }

      const contentLength = Number(request.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > 16_384) {
        return json({ error: "Enter an inquiry message of 1 to 4,000 characters." }, 400);
      }
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "Enter an inquiry message of 1 to 4,000 characters." }, 400); }
      const message = typeof body?.body === "string" ? body.body.trim() : "";
      if (message.length < 1 || message.length > 4000) {
        return json({ error: "Enter an inquiry message of 1 to 4,000 characters." }, 400);
      }
      try {
        const result = await withPublicFunction(env, false, async (client) => {
          const inserted = await client.query<{ payload: { sent?: boolean } | null }>(
            "SELECT private.dutstar_public_transfer_inquiry_message_v1($1,$2) AS payload",
            [tokenHash, message],
          );
          return inserted.rows[0]?.payload ?? null;
        });
        if (!result?.sent) return json({ error: "This inquiry link is invalid or expired." }, 404);
        return json({
          sent: true,
          message: "Your inquiry was delivered to the sender's dedicated support inbox.",
        }, 201);
      } catch {
        return json({ error: "TRANSFER_INQUIRY_UNAVAILABLE" }, 503);
      }
    }

    // Administrative access is based on the verified primary Clerk email,
    // never on client-supplied email or editable public user metadata.
    if (url.pathname === "/api/bank/admin/access" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const authorization = await getAdminAuthorization(claims.sub, env);
        return json({
          allowed: Boolean(authorization),
          roles: authorization ? [authorization.role] : [],
          permissions: authorization ? authorization.permissions : [],
        });
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
    }

    // Admin summary and ledger request queue use separate fixed-purpose
    // read functions. Deposit and withdrawal requests share the same queue.
    if (
      (url.pathname === "/api/bank/admin/summary" ||
        url.pathname === "/api/bank/admin/ledger-requests") &&
      request.method === "GET"
    ) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503); }
      const requiredPermission = url.pathname === "/api/bank/admin/ledger-requests"
        ? "admin:funding:review" : "admin:overview:read";
      if (!authorization || !adminHasPermission(authorization, requiredPermission)) {
        return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      }
      try {
        let userId: string | null = null;
        if (url.pathname === "/api/bank/admin/ledger-requests") {
          userId = url.searchParams.get("userId");
          if (userId !== null && (userId.length < 1 || userId.length > 128)) {
            return json({ error: "INVALID_ADMIN_QUEUE_FILTER" }, 400);
          }
          const queue = await withAdminLedgerRequestsRead<unknown[]>(env, userId);
          return json(queue);
        }
        const overview = await withAdminOverviewRead<{ summary: Record<string, unknown> }>(env, null);
        return json(overview.summary);
      } catch (error) {
        console.error("DUTSTAR_ADMIN_OVERVIEW_READ_FAILED", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "ADMIN_OVERVIEW_UNAVAILABLE" }, 503);
      }
    }

    // Read-only single-customer detail. The user identifier is path-only;
    // authorization is derived from the verified Clerk session and role map.
    const adminUserDetailPrefix = "/api/bank/admin/users/";
    if (url.pathname.startsWith(adminUserDetailPrefix) && request.method === "GET" &&
        !url.pathname.slice(adminUserDetailPrefix.length).includes("/")) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization: Awaited<ReturnType<typeof getAdminAuthorization>>;
      try {
        authorization = await getAdminAuthorization(claims.sub, env);
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      if (!authorization) return json({ error: "ADMIN_ACCESS_DENIED" }, 403);
      if (!adminHasPermission(authorization, "admin:customers:read")) {
        return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      }
      let userId: string;
      try { userId = decodeURIComponent(url.pathname.slice(adminUserDetailPrefix.length)); }
      catch { return json({ error: "INVALID_ADMIN_CUSTOMER_ID" }, 400); }
      if (!userId || userId.length > 128 || userId.includes("/")) {
        return json({ error: "INVALID_ADMIN_CUSTOMER_ID" }, 400);
      }
      try {
        const detail = await withAdminCustomerDetailRead<Record<string, unknown>>(env, userId);
        if (!detail) return json({ error: "CUSTOMER_NOT_FOUND" }, 404);
        return json(detail);
      } catch (error) {
        console.error("DUTSTAR_ADMIN_CUSTOMER_DETAIL_READ_FAILED", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "ADMIN_CUSTOMER_DETAIL_UNAVAILABLE" }, 503);
      }
    }

    // Read-only admin workspace lists. Each route is allowlist-gated and
    // delegates to a bounded SECURITY DEFINER query; the connection role gets
    // no direct customer, wallet, transaction, or ledger table access.
    if (
      (url.pathname === "/api/bank/admin/users" ||
       url.pathname === "/api/bank/admin/accounts" ||
       url.pathname === "/api/bank/admin/transactions") &&
      request.method === "GET"
    ) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const authorization = await getAdminAuthorization(claims.sub, env);
        if (!authorization) return json({ error: "ADMIN_ACCESS_DENIED" }, 403);
        const requestedKind = url.pathname.endsWith("/users") ? "users"
          : url.pathname.endsWith("/accounts") ? "accounts" : "transactions";
        const requiredPermission = requestedKind === "users" ? "admin:customers:read"
          : requestedKind === "accounts" ? "admin:accounts:read" : "admin:transactions:read";
        if (!adminHasPermission(authorization, requiredPermission)) {
          return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
        }
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      const kind = url.pathname.endsWith("/users") ? "users"
        : url.pathname.endsWith("/accounts") ? "accounts" : "transactions";
      const get = (key: string, max = 100) => {
        const value = url.searchParams.get(key)?.trim() ?? "";
        return value ? value.slice(0,max) : null;
      };
      const intParam = (key: string, fallback: number, max: number) => {
        const raw = url.searchParams.get(key);
        if (raw === null || raw === "") return fallback;
        const parsed = Number(raw);
        return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed,max) : null;
      };
      const page = intParam("page",1,1_000_000);
      const pageSize = intParam(kind === "users" ? "limit" : "pageSize", kind === "users" ? 50 : 25, 100);
      if (page === null || pageSize === null) return json({ error: "INVALID_ADMIN_PAGE" },400);
      const currency = get("currency",3);
      if (currency && !["USD","EUR","GBP","NGN","CAD","AUD"].includes(currency)) {
        return json({ error: "INVALID_ADMIN_CURRENCY" },400);
      }
      const fromDate = get("fromDate",10);
      const toDate = get("toDate",10);
      const datePattern = /^\d{4}-\d{2}-\d{2}$/;
      if ((fromDate && !datePattern.test(fromDate)) || (toDate && !datePattern.test(toDate))) {
        return json({ error: "INVALID_ADMIN_DATE" },400);
      }
      const minimumAmount = get("minimumAmount",24);
      const maximumAmount = get("maximumAmount",24);
      const amountPattern = /^\d{1,12}(\.\d{1,2})?$/;
      if ((minimumAmount && !amountPattern.test(minimumAmount)) ||
          (maximumAmount && !amountPattern.test(maximumAmount))) {
        return json({ error: "INVALID_ADMIN_AMOUNT_FILTER" },400);
      }
      try {
        const payload = await withAdminWorkspaceRead<Record<string,unknown>>(env,{
          kind, search:get("search"), status:get(kind === "users" ? "accountStatus" : "status",32),
          currency, page, pageSize,
          customer:kind === "transactions" ? get("customer") : null,
          type:kind === "users" ? get("vaultSubscriptionStatus",32) : kind === "transactions" ? get("type",40) : null,
          fromDate:kind === "transactions" ? fromDate : null,
          toDate:kind === "transactions" ? toDate : null,
          minimumAmount:kind === "transactions" ? minimumAmount : null,
          maximumAmount:kind === "transactions" ? maximumAmount : null,
        });
        return json(payload);
      } catch (error) {
        console.error("DUTSTAR_ADMIN_WORKSPACE_READ_FAILED", {
          kind, errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "ADMIN_WORKSPACE_READ_UNAVAILABLE" },503);
      }
    }

    // Bounded read-only audit log access. Only administrators with overview
    // read permission can query the immutable audit history; the DB role can
    // execute this fixed-purpose function and cannot read audit/customer tables.

    if (url.pathname === "/api/bank/admin/restrictions" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const authorization = await getAdminAuthorization(claims.sub, env);
        if (!authorization || !adminHasPermission(authorization, "admin:restrictions:write")) {
          return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
        }
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "INVALID_RESTRICTION_REQUEST" }, 400);
        body = parsed as Record<string, unknown>;
      } catch { return json({ error: "INVALID_RESTRICTION_REQUEST" }, 400); }
      const allowedKeys = new Set(["userId","walletId","type","effectiveAt","expiresAt","transactionPin","confirmed"]);
      if (Object.keys(body).some((key) => !allowedKeys.has(key)) ||
          typeof body.userId !== "string" || !body.userId.trim() || body.userId.length > 128 ||
          typeof body.type !== "string" ||
          !["suspend_user","restrict_outgoing_transfers","restrict_withdrawals","restrict_deposits","freeze_wallet","under_review","read_only"].includes(body.type) ||
          typeof body.effectiveAt !== "string" || !Number.isFinite(Date.parse(body.effectiveAt)) ||
          (body.expiresAt !== undefined && body.expiresAt !== null && (typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt)))) ||
          (body.walletId !== undefined && body.walletId !== null && (typeof body.walletId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.walletId))) ||
          (body.type === "freeze_wallet" && (typeof body.walletId !== "string" || !body.walletId)) ||
          typeof body.transactionPin !== "string" || !/^\d{6}$/.test(body.transactionPin) ||
          body.confirmed !== true) {
        return json({ error: "INVALID_RESTRICTION_REQUEST" }, 400);
      }
      const effective = new Date(body.effectiveAt as string);
      const expiry = body.expiresAt == null ? null : new Date(body.expiresAt as string);
      if (expiry && expiry.getTime() <= effective.getTime()) return json({ error: "INVALID_RESTRICTION_EXPIRY" }, 400);
      try {
        const pin = await verifyAdminActorTransactionPin(env, claims.sub, body.transactionPin);
        if (pin !== "valid") {
          const status = pin === "locked" ? 423 : pin === "not_configured" ? 409 : pin === "missing_user" ? 404 : 401;
          return json({ error: pin === "locked" ? "TRANSACTION_PIN_LOCKED" : pin === "not_configured" ? "TRANSACTION_PIN_NOT_CONFIGURED" : pin === "missing_user" ? "ADMIN_ACCOUNT_NOT_FOUND" : "INVALID_TRANSACTION_PIN" }, status);
        }
        const type = body.type as string;
        const walletId = typeof body.walletId === "string" ? body.walletId : null;
        const effectiveAt = effective.toISOString();
        const expiresAt = expiry?.toISOString() ?? null;
        const auditReason = `Automatically generated audit reason for create restriction (type=${type}, walletId=${walletId ?? "account-wide"}, effectiveAt=${effectiveAt}, expiresAt=${expiresAt ?? "none"}).`;
        const result = await withAdminRestrictionMutation<Record<string, unknown>>(env, {
          action: "create", actorUserId: claims.sub, targetUserId: (body.userId as string).trim(),
          restrictionId: null, type, walletId, effectiveAt, expiresAt, reason: auditReason,
        });
        return json(result, 201);
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === "P0002") return json({ error: "CUSTOMER_OR_WALLET_NOT_FOUND" }, 404);
        if (code === "23503") return json({ error: "WALLET_NOT_OWNED_BY_CUSTOMER" }, 409);
        if (code === "22023") return json({ error: "INVALID_RESTRICTION_REQUEST" }, 400);
        console.error("DUTSTAR_ADMIN_RESTRICTION_CREATE_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "RESTRICTION_CREATE_UNAVAILABLE" }, 503);
      }
    }

    const removeRestrictionMatch = url.pathname.match(/^\/api\/bank\/admin\/restrictions\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/remove$/i);
    if (removeRestrictionMatch && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const authorization = await getAdminAuthorization(claims.sub, env);
        if (!authorization || !adminHasPermission(authorization, "admin:restrictions:write")) {
          return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
        }
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "INVALID_RESTRICTION_REMOVAL" }, 400);
        body = parsed as Record<string, unknown>;
      } catch { return json({ error: "INVALID_RESTRICTION_REMOVAL" }, 400); }
      if (Object.keys(body).some((key) => !["transactionPin","confirmed"].includes(key)) ||
          typeof body.transactionPin !== "string" || !/^\d{6}$/.test(body.transactionPin) || body.confirmed !== true) {
        return json({ error: "INVALID_RESTRICTION_REMOVAL" }, 400);
      }
      try {
        const pin = await verifyAdminActorTransactionPin(env, claims.sub, body.transactionPin);
        if (pin !== "valid") {
          const status = pin === "locked" ? 423 : pin === "not_configured" ? 409 : pin === "missing_user" ? 404 : 401;
          return json({ error: pin === "locked" ? "TRANSACTION_PIN_LOCKED" : pin === "not_configured" ? "TRANSACTION_PIN_NOT_CONFIGURED" : pin === "missing_user" ? "ADMIN_ACCOUNT_NOT_FOUND" : "INVALID_TRANSACTION_PIN" }, status);
        }
        const restrictionId = removeRestrictionMatch[1];
        const auditReason = `Automatically generated audit reason for remove restriction (restrictionId=${restrictionId}).`;
        const result = await withAdminRestrictionMutation<Record<string, unknown>>(env, {
          action: "remove", actorUserId: claims.sub, targetUserId: null,
          restrictionId, type: null, walletId: null, effectiveAt: null, expiresAt: null, reason: auditReason,
        });
        return json(result);
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === "P0002") return json({ error: "RESTRICTION_NOT_FOUND" }, 404);
        if (code === "23505") return json({ error: "RESTRICTION_ALREADY_REMOVED" }, 409);
        if (code === "22023") return json({ error: "INVALID_RESTRICTION_REMOVAL" }, 400);
        console.error("DUTSTAR_ADMIN_RESTRICTION_REMOVE_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "RESTRICTION_REMOVE_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/admin/restrictions" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const authorization = await getAdminAuthorization(claims.sub, env);
        if (!authorization || !adminHasPermission(authorization, "admin:restrictions:read")) {
          return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
        }
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      const allowedParams = new Set(["page", "pageSize", "type", "status", "search"]);
      for (const key of url.searchParams.keys()) {
        if (!allowedParams.has(key)) return json({ error: "INVALID_RESTRICTION_FILTER" }, 400);
      }
      const parsePositiveInt = (key: string, fallback: number, maximum: number) => {
        const raw = url.searchParams.get(key);
        if (raw === null) return fallback;
        if (!/^\d{1,7}$/.test(raw)) return null;
        const value = Number(raw);
        return Number.isSafeInteger(value) && value >= 1 && value <= maximum ? value : null;
      };
      const page = parsePositiveInt("page", 1, 100_000);
      const pageSize = parsePositiveInt("pageSize", 25, 100);
      const type = url.searchParams.get("type")?.trim() ?? "";
      const status = url.searchParams.get("status")?.trim() ?? "";
      const search = url.searchParams.get("search")?.trim() ?? "";
      const allowedTypes = new Set([
        "suspend_user", "restrict_outgoing_transfers", "restrict_withdrawals",
        "restrict_deposits", "freeze_wallet", "under_review", "read_only",
      ]);
      const allowedStatuses = new Set(["active", "scheduled", "expired", "removed"]);
      if (
        page === null || pageSize === null ||
        (type && !allowedTypes.has(type)) ||
        (status && !allowedStatuses.has(status)) ||
        search.length > 100
      ) return json({ error: "INVALID_RESTRICTION_FILTER" }, 400);
      try {
        const payload = await withAdminRestrictionsRead<Record<string, unknown>>(env, {
          page, pageSize, type: type || null, status: status || null, search: search || null,
        });
        return json(payload);
      } catch (error) {
        console.error("DUTSTAR_ADMIN_RESTRICTIONS_READ_FAILED", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "ADMIN_RESTRICTIONS_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/admin/settings" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const authorization = await getAdminAuthorization(claims.sub, env);
        if (!authorization || !adminHasPermission(authorization, "admin:settings:read")) {
          return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
        }
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      try {
        const payload = await withAdminSettingsRead<Record<string, unknown>>(env);
        return json(payload);
      } catch (error) {
        console.error("DUTSTAR_ADMIN_SETTINGS_READ_FAILED", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "ADMIN_SETTINGS_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/admin/audit-logs" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const authorization = await getAdminAuthorization(claims.sub, env);
        if (!authorization || !adminHasPermission(authorization, "admin:audit:read")) {
          return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
        }
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      const allowedParams = new Set(["page", "pageSize", "action", "search"]);
      for (const key of url.searchParams.keys()) {
        if (!allowedParams.has(key)) return json({ error: "INVALID_AUDIT_LOG_FILTER" }, 400);
      }
      const parsePositiveInt = (key: string, fallback: number, maximum: number) => {
        const raw = url.searchParams.get(key);
        if (raw === null) return fallback;
        if (!/^\d{1,7}$/.test(raw)) return null;
        const value = Number(raw);
        return Number.isSafeInteger(value) && value >= 1 && value <= maximum ? value : null;
      };
      const page = parsePositiveInt("page", 1, 100_000);
      const pageSize = parsePositiveInt("pageSize", 25, 100);
      const action = url.searchParams.get("action")?.trim() ?? "";
      const search = url.searchParams.get("search")?.trim() ?? "";
      if (page === null || pageSize === null || action.length > 80 || search.length > 100) {
        return json({ error: "INVALID_AUDIT_LOG_FILTER" }, 400);
      }
      try {
        const payload = await withAdminAuditLogsRead<Record<string, unknown>>(env, {
          page, pageSize, action: action || null, search: search || null,
        });
        return json(payload);
      } catch (error) {
        console.error("DUTSTAR_ADMIN_AUDIT_LOG_READ_FAILED", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "ADMIN_AUDIT_LOGS_UNAVAILABLE" }, 503);
      }
    }

    // Admin-issued credits use a dedicated, non-login database capability.
    // Clerk identity and the verified allowlist role are resolved server-side.
    if (url.pathname === "/api/bank/admin/funding" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization: Awaited<ReturnType<typeof getAdminAuthorization>>;
      try {
        authorization = await getAdminAuthorization(claims.sub, env);
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      if (!authorization) return json({ error: "ADMIN_ACCESS_DENIED" }, 403);
      if (!adminHasPermission(authorization, "admin:credits:issue")) {
        return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return json({ error: "INVALID_ADMIN_FUNDING_REQUEST" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return json({ error: "INVALID_ADMIN_FUNDING_REQUEST" }, 400);
      }
      const targetUserId = typeof body.targetUserId === "string" ? body.targetUserId.trim() : "";
      const walletId = typeof body.walletId === "string" ? body.walletId.trim() : "";
      const amountMinor = typeof body.amountMinor === "string" ? body.amountMinor : "";
      const currency = typeof body.currency === "string" ? body.currency : "";
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
      if (!targetUserId || targetUserId.length > 128 ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(walletId) ||
          !/^\d{1,19}$/.test(amountMinor) || BigInt(amountMinor) <= 0n ||
          !["USD","EUR","GBP","NGN","CAD","AUD"].includes(currency) ||
          reason.length < 8 || reason.length > 1000 ||
          idempotencyKey.length < 8 || idempotencyKey.length > 128) {
        return json({ error: "INVALID_ADMIN_FUNDING_REQUEST" }, 400);
      }
      try {
        const result = await withAdminCreditIssue<Record<string, unknown>>(env, {
          actorUserId: claims.sub,
          actorEmail: authorization.email,
          actorRole: authorization.role,
          targetUserId,
          walletId,
          amountMinor,
          currency,
          reason,
          idempotencyKey,
        });
        return json(result, result.duplicate === true ? 200 : 201);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code) : "";
        if (code === "23505") return json({ error: "IDEMPOTENCY_CONFLICT" }, 409);
        if (code === "P0002") return json({ error: "ADMIN_FUNDING_TARGET_NOT_FOUND" }, 404);
        if (code === "22023") return json({ error: "INVALID_ADMIN_FUNDING_REQUEST" }, 400);
        if (code === "22003") return json({ error: "ADMIN_FUNDING_LIMIT_EXCEEDED" }, 422);
        if (code === "55000") return json({ error: "ADMIN_FUNDING_NOT_PERMITTED" }, 409);
        console.error("DUTSTAR_ADMIN_FUNDING_FAILED", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "ADMIN_FUNDING_UNAVAILABLE" }, 503);
      }
    }


    if (url.pathname.startsWith("/api/bank/admin/users/") && url.pathname.endsWith("/access-controls") && request.method === "PATCH") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization: Awaited<ReturnType<typeof getAdminAuthorization>>;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503); }
      if (!authorization || !adminHasPermission(authorization, "admin:customers:write")) return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      const match = url.pathname.match(/^\/api\/bank\/admin\/users\/([^/]+)\/access-controls$/);
      if (!match) return json({ error: "INVALID_CUSTOMER_ID" }, 400);
      const targetUserId = decodeURIComponent(match[1]);
      if (!targetUserId || targetUserId.length > 128 || targetUserId === claims.sub) return json({ error: "INVALID_CUSTOMER_ID" }, 400);
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "INVALID_ACCESS_CONTROL_REQUEST" }, 400);
        body = parsed as Record<string, unknown>;
      } catch { return json({ error: "INVALID_ACCESS_CONTROL_REQUEST" }, 400); }
      if (typeof body.transactionPin !== "string" || !/^\d{6}$/.test(body.transactionPin) ||
          typeof body.testingModeDisabled !== "boolean" || typeof body.transferAccessGranted !== "boolean" ||
          typeof body.supportAccessGranted !== "boolean" || body.confirmed !== true ||
          (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length < 10 || body.reason.trim().length > 500))) {
        return json({ error: "INVALID_ACCESS_CONTROL_REQUEST" }, 400);
      }
      try {
        const pin = await verifyAdminActorTransactionPin(env, claims.sub, body.transactionPin);
        if (pin !== "valid") {
          const status = pin === "locked" ? 423 : pin === "not_configured" ? 409 : pin === "missing_user" ? 404 : 401;
          return json({ error: pin === "locked" ? "TRANSACTION_PIN_LOCKED" : pin === "not_configured" ? "TRANSACTION_PIN_NOT_CONFIGURED" : pin === "missing_user" ? "ADMIN_ACCOUNT_NOT_FOUND" : "INVALID_TRANSACTION_PIN" }, status);
        }
        const result = await withAdminCustomerAccessUpdate<Record<string, unknown>>(env, {
          actorUserId: claims.sub, targetUserId,
          testingModeDisabled: body.testingModeDisabled,
          transferAccessGranted: body.transferAccessGranted,
          supportAccessGranted: body.supportAccessGranted,
          reason: typeof body.reason === "string" ? body.reason.trim() : "Administrator confirmed customer-specific access-control changes in the DUTSTAR admin workspace.",
        });
        return json(result);
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === "P0002") return json({ error: "CUSTOMER_NOT_FOUND" }, 404);
        if (code === "42501") return json({ error: "ADMIN_ACTION_NOT_PERMITTED" }, 403);
        console.error("DUTSTAR_ADMIN_CUSTOMER_ACCESS_UPDATE_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "CUSTOMER_ACCESS_UPDATE_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/admin/erasure-requests" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization: Awaited<ReturnType<typeof getAdminAuthorization>>;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503); }
      if (!authorization || !adminHasPermission(authorization, "admin:customers:erase:read")) return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      try {
        const result = await withAdminErasureAction<Record<string, unknown>>(env, { action: "list", actorUserId: claims.sub, actorEmail: authorization.email });
        return json(result);
      } catch (error) {
        console.error("DUTSTAR_ERASURE_LIST_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "ERASURE_WORKFLOW_UNAVAILABLE" }, 503);
      }
    }

    // Customer erasure is staged: request and independent approval are recorded
    // first. This endpoint never scrubs customer data or deletes a Clerk identity.
    if (url.pathname === "/api/bank/admin/erasure-requests" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization: Awaited<ReturnType<typeof getAdminAuthorization>>;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503); }
      if (!authorization || !adminHasPermission(authorization, "admin:customers:erase:request")) {
        return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "INVALID_ERASURE_REQUEST" }, 400);
        body = parsed as Record<string, unknown>;
      } catch { return json({ error: "INVALID_ERASURE_REQUEST" }, 400); }
      const targetUserId = typeof body.targetUserId === "string" ? body.targetUserId.trim() : "";
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (!targetUserId || targetUserId.length > 128 || reason.length < 10 || reason.length > 500 || targetUserId === claims.sub) {
        return json({ error: "INVALID_ERASURE_REQUEST" }, 400);
      }
      try {
        if (await getAllowlistedAdminEmail(targetUserId, env)) {
          return json({ error: "PROTECTED_ADMIN_ACCOUNT" }, 409);
        }
        const result = await withAdminErasureAction<Record<string, unknown>>(env, {
          action: "request", actorUserId: claims.sub, actorEmail: authorization.email, targetUserId, reason,
        });
        return json(result, 201);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
        if (code === "P0002") return json({ error: "CUSTOMER_NOT_FOUND" }, 404);
        if (code === "23505") return json({ error: "ERASURE_REQUEST_ALREADY_PENDING" }, 409);
        if (code === "22023") return json({ error: "INVALID_ERASURE_REQUEST" }, 400);
        console.error("DUTSTAR_ERASURE_REQUEST_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "ERASURE_WORKFLOW_UNAVAILABLE" }, 503);
      }
    }

    const erasureHoldMatch = url.pathname.match(/^\/api\/bank\/admin\/erasure-requests\/([0-9a-f-]{36})\/legal-hold$/i);
    if (erasureHoldMatch && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization: Awaited<ReturnType<typeof getAdminAuthorization>>;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503); }
      if (!authorization || !adminHasPermission(authorization, "admin:security:write")) return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "INVALID_LEGAL_HOLD_REQUEST" }, 400);
        body = parsed as Record<string, unknown>;
      } catch { return json({ error: "INVALID_LEGAL_HOLD_REQUEST" }, 400); }
      const action = body.action === "hold" ? "set_hold" : body.action === "release" ? "release_hold" : null;
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (!action || reason.length < 10 || reason.length > 500) return json({ error: "INVALID_LEGAL_HOLD_REQUEST" }, 400);
      try {
        const result = await withAdminErasureAction<Record<string, unknown>>(env, { action, actorUserId: claims.sub, actorEmail: authorization.email, requestId: erasureHoldMatch[1], reason });
        return json(result);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
        if (code === "P0002") return json({ error: "ERASURE_REQUEST_NOT_FOUND" }, 404);
        if (code === "22023") return json({ error: "ERASURE_REQUEST_NOT_ACTIONABLE" }, 409);
        console.error("DUTSTAR_ERASURE_LEGAL_HOLD_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "ERASURE_WORKFLOW_UNAVAILABLE" }, 503);
      }
    }

    const erasureApprovalMatch = url.pathname.match(/^\/api\/bank\/admin\/erasure-requests\/([0-9a-f-]{36})\/approve$/i);
    if (erasureApprovalMatch && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization: Awaited<ReturnType<typeof getAdminAuthorization>>;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503); }
      if (!authorization || !adminHasPermission(authorization, "admin:customers:erase:approve")) {
        return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      }
      try {
        const result = await withAdminErasureAction<Record<string, unknown>>(env, {
          action: "approve", actorUserId: claims.sub, actorEmail: authorization.email,
          requestId: erasureApprovalMatch[1],
        });
        return json(result);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
        if (code === "P0002") return json({ error: "ERASURE_REQUEST_NOT_FOUND" }, 404);
        if (code === "42501") return json({ error: "INDEPENDENT_APPROVAL_REQUIRED" }, 403);
        if (code === "55000") return json({ error: "ERASURE_BLOCKED_BY_LEGAL_HOLD" }, 409);
        if (code === "22023") return json({ error: "ERASURE_REQUEST_NOT_APPROVABLE" }, 409);
        console.error("DUTSTAR_ERASURE_APPROVAL_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "ERASURE_WORKFLOW_UNAVAILABLE" }, 503);
      }
    }

    const ledgerReviewMatch = url.pathname.match(/^\/api\/bank\/admin\/ledger-requests\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i);
    if (ledgerReviewMatch && request.method === "PATCH") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (Object.keys(body).some((key) => !["decision","transactionPin"].includes(key)) ||
          !["approve","reject"].includes(body.decision) ||
          typeof body.transactionPin !== "string" || !/^[0-9]{6}$/.test(body.transactionPin)) {
        return json({ error: "INVALID_LEDGER_REVIEW" }, 400);
      }
      let authorization;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_UNAVAILABLE" }, 503); }
      if (!authorization || !adminHasPermission(authorization, "admin:funding:review")) {
        return json({ error: "ADMIN_PERMISSION_REQUIRED" }, 403);
      }
      const pinResult = await verifyAdminActorTransactionPin(env, claims.sub, body.transactionPin);
      if (pinResult === "locked") return json({ error: "PIN_LOCKED", retryAfterSeconds: 900 }, 429);
      if (pinResult === "invalid") return json({ error: "TRANSACTION_PIN_INCORRECT" }, 403);
      if (pinResult !== "valid") return json({ error: "ADMIN_TRANSACTION_PIN_NOT_CONFIGURED" }, 409);
      try {
        const decision = body.decision as "approve" | "reject";
        const result = await withAdminLedgerReview(env, {
          actorUserId: claims.sub,
          requestId: ledgerReviewMatch[1],
          decision,
          reason: `DUTSTAR allowlisted administrator ${authorization.email} reviewed the customer ledger request.`,
        });
        return json(result);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code) : "";
        if (code === "P0002") return json({ error: "LEDGER_REQUEST_NOT_FOUND" }, 404);
        if (code === "23505") return json({ error: "LEDGER_REQUEST_ALREADY_REVIEWED" }, 409);
        if (code === "42501") return json({ error: "LEDGER_REQUEST_RESTRICTED" }, 403);
        if (code === "22023") return json({ error: "LEDGER_REQUEST_CANNOT_BE_APPROVED" }, 409);
        return json({ error: "LEDGER_REVIEW_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/admin/support/conversations" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_UNAVAILABLE" }, 503); }
      if (!authorization || !adminHasPermission(authorization, "admin:support:read")) {
        return json({ error: "ADMIN_PERMISSION_REQUIRED" }, 403);
      }
      const status = url.searchParams.get("status");
      const search = url.searchParams.get("search")?.trim() || null;
      if ((status !== null && !["open","closed"].includes(status)) || (search !== null && search.length > 100)) {
        return json({ error: "INVALID_SUPPORT_FILTER" }, 400);
      }
      try {
        const conversations = await withAdminSupportRead<unknown[]>(env,"conversations",[status,search]);
        return jsonWithHeaders({ conversations: conversations ?? [] },200,{"cache-control":"no-store"});
      } catch { return json({ error: "ADMIN_SUPPORT_INBOX_UNAVAILABLE" },503); }
    }

    const adminSupportMessagesMatch = url.pathname.match(/^\/api\/bank\/admin\/support\/conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/messages$/i);
    if (adminSupportMessagesMatch && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let authorization;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_UNAVAILABLE" }, 503); }
      if (!authorization || !adminHasPermission(authorization, "admin:support:read")) {
        return json({ error: "ADMIN_PERMISSION_REQUIRED" },403);
      }
      try {
        const messages = await withAdminSupportRead<unknown[]>(env,"messages",[adminSupportMessagesMatch[1]]);
        if (messages === null) return json({ error: "SUPPORT_CONVERSATION_NOT_FOUND" },404);
        return jsonWithHeaders({ messages },200,{"cache-control":"no-store"});
      } catch { return json({ error: "ADMIN_SUPPORT_MESSAGES_UNAVAILABLE" },503); }
    }

    if (adminSupportMessagesMatch && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" },401);
      let authorization;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_UNAVAILABLE" },503); }
      if (!authorization || !adminHasPermission(authorization,"admin:support:write")) {
        return json({ error: "ADMIN_PERMISSION_REQUIRED" },403);
      }
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" },400); }
      if (Object.keys(body).length !== 1 || typeof body.body !== "string" ||
          body.body.trim().length < 1 || body.body.trim().length > 4000) {
        return json({ error: "INVALID_SUPPORT_MESSAGE" },400);
      }
      try {
        const message = await withAdminSupportWrite<unknown>(env,"reply",[
          claims.sub,adminSupportMessagesMatch[1],body.body.trim(),
        ]);
        return json({ message },201);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code) : "";
        if (code === "P0002") return json({ error: "SUPPORT_CONVERSATION_NOT_FOUND" },404);
        if (code === "22023") return json({ error: "INVALID_SUPPORT_MESSAGE" },400);
        return json({ error: "ADMIN_SUPPORT_REPLY_UNAVAILABLE" },503);
      }
    }

    const adminSupportReadMatch = url.pathname.match(/^\/api\/bank\/admin\/support\/conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/read$/i);
    if (adminSupportReadMatch && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" },401);
      let authorization;
      try { authorization = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_UNAVAILABLE" },503); }
      if (!authorization || !adminHasPermission(authorization,"admin:support:read")) {
        return json({ error: "ADMIN_PERMISSION_REQUIRED" },403);
      }
      try {
        const result = await withAdminSupportWrite<{ markedRead: boolean }>(env,"markRead",[adminSupportReadMatch[1]]);
        return json(result);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code) : "";
        if (code === "P0002") return json({ error: "SUPPORT_CONVERSATION_NOT_FOUND" },404);
        return json({ error: "ADMIN_SUPPORT_READ_UPDATE_FAILED" },503);
      }
    }

    if (url.pathname.startsWith("/api/bank/admin/")) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const adminEmail = await getAllowlistedAdminEmail(claims.sub, env);
        if (!adminEmail) return json({ error: "ADMIN_ACCESS_DENIED" }, 403);
      } catch {
        return json({ error: "ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      return json({ error: "ADMIN_API_NOT_MIGRATED" }, 503);
    }

    if (url.pathname === "/api/bank/dashboard" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        // A dashboard request must not fail solely because an older or
        // interrupted signup left the verified Clerk user without a bank row.
        // Reuse the same trusted provisioning function as /api/bank/me; never
        // trust profile details supplied by the browser and never overwrite an
        // existing customer record.
        const existingProfile = await withCustomerRead(
          env,
          claims.sub,
          (client) => customerProfile(client, claims.sub!),
        );
        if (!existingProfile) {
          const identity = await getVerifiedClerkIdentity(claims.sub, env);
          if (!identity) {
            return json({
              error: "VERIFIED_PRIMARY_EMAIL_REQUIRED",
              message: "Verify your primary email before accessing your DUTSTAR dashboard.",
            }, 403);
          }
          // Names are optional profile fields. A verified identity is enough
          // to provision the bank profile and render the dashboard.
          await withCustomerWrite(env, claims.sub, (client) => client.query(
            "SELECT * FROM public.ensure_dutstar_customer_profile($1,$2,$3,$4,false)",
            [claims.sub, identity.email, identity.firstName ?? null, identity.lastName ?? null],
          ));
        }

        // Profile creation and wallet creation are separate so interrupted
        // legacy signups are repaired without changing existing balances.
        await ensureCustomerWallets(env, claims.sub);

        const dashboard = await withCustomerRead(env, claims.sub, async (client) => {
          const profile = await customerProfile(client, claims.sub!);
          if (!profile) return null;
          const accountStatus = profile.account_status === "suspended" || profile.active_restrictions.includes("suspend_user")
            ? "suspended"
            : profile.account_status === "restricted" || profile.active_restrictions.length > 0
              ? "restricted"
              : "active";
          const wallets = await customerWallets(client, claims.sub!);
          const recentTransactions = await customerTransactions(client, claims.sub!, url, 10);
          const tierId = ["silver","gold","bronze"].includes(profile.admin_account_tier) ? profile.admin_account_tier : "standard";
          const tierNames: Record<string,string> = { standard: "Standard 🏦", silver: "Silver", gold: "Gold", bronze: "Bronze" };
          return {
            profile: {
              id: profile.id, email: profile.email, customerId: profile.customer_id,
              firstName: profile.first_name, lastName: profile.last_name, address: profile.address,
              phone: profile.phone, country: profile.country, dateOfBirth: profile.date_of_birth,
              cityOfOrigin: profile.city_of_origin, occupation: profile.occupation,
              profileSetupComplete: Boolean(profile.profile_setup_completed_at),
              transferAccessGranted: Boolean(profile.transfer_access_granted),
              transactionPinConfigured: Boolean(profile.transaction_pin_configured),
              accountStatus,
              vaultSubscriptionActive: profile.vault_subscription_status === "active" && profile.vault_subscription_expires_at && new Date(profile.vault_subscription_expires_at).getTime() > Date.now(),
              vaultAccessActive: Boolean(profile.vault_admin_grant_active) ||
                (profile.vault_subscription_status === "active" && Boolean(profile.vault_subscription_expires_at) &&
                  new Date(profile.vault_subscription_expires_at).getTime() > Date.now()),
              vaultAccessSource: Boolean(profile.vault_admin_grant_active) ? "admin_grant" :
                (profile.vault_subscription_status === "active" && Boolean(profile.vault_subscription_expires_at) &&
                  new Date(profile.vault_subscription_expires_at).getTime() > Date.now())
                  ? "paystack_subscription" : "none",
              depositAllowed: false, withdrawalAllowed: false,
              accountTier: { id: tierId, name: tierNames[tierId], source: profile.admin_account_tier ? "admin_assignment" : "default" },
              testingMode: false,
              createdAt: profile.created_at,
            },
            wallets, recentTransactions, referenceCurrency: "USD", internalLedger: true,
          };
        });
        if (!dashboard) {
          console.error("DUTSTAR_BANK_DASHBOARD_PROFILE_MISSING", {
            reason: "profile_not_found_after_provisioning",
          });
          return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        }
        return json(dashboard);
      } catch (error) {
        // Keep production logs useful without exposing tokens, customer IDs,
        // email addresses, SQL text, or private banking data.
        console.error("DUTSTAR_BANK_DASHBOARD_UNAVAILABLE", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "BANK_DASHBOARD_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/me" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        let profile = await withCustomerRead(env, claims.sub, (client) => customerProfile(client, claims.sub!));
        if (!profile) {
          const identity = await getVerifiedClerkIdentity(claims.sub, env);
          if (!identity) return json({ error: "VERIFIED_PRIMARY_EMAIL_REQUIRED", message: "Verify your primary email before setting up your DUTSTAR profile." }, 403);
          // Keep profile completion separate from verified-email access.
          await withCustomerWrite(env, claims.sub, (client) => client.query(
            "SELECT * FROM public.ensure_dutstar_customer_profile($1,$2,$3,$4,false)",
            [claims.sub, identity.email, identity.firstName ?? null, identity.lastName ?? null],
          ));
          profile = await withCustomerRead(env, claims.sub, (client) => customerProfile(client, claims.sub!));
        }
        if (!profile) return json({ error: "BANK_ACCOUNT_NOT_FOUND", message: "Your bank profile could not be linked. Try again or contact DUTSTAR support." }, 404);
        return json({
          id: profile.id, email: profile.email, customerId: profile.customer_id,
          firstName: profile.first_name, lastName: profile.last_name, address: profile.address,
          phone: profile.phone, country: profile.country, dateOfBirth: profile.date_of_birth,
          cityOfOrigin: profile.city_of_origin, occupation: profile.occupation,
          profileSetupComplete: Boolean(profile.profile_setup_completed_at),
          transferAccessGranted: Boolean(profile.transfer_access_granted),
          transactionPinConfigured: Boolean(profile.transaction_pin_configured),
          accountStatus: profile.account_status === "suspended" || profile.active_restrictions.includes("suspend_user") ? "suspended" : profile.account_status === "restricted" || profile.active_restrictions.length > 0 ? "restricted" : "active",
          vaultSubscriptionActive: profile.vault_subscription_status === "active" && profile.vault_subscription_expires_at && new Date(profile.vault_subscription_expires_at).getTime() > Date.now(),
          vaultAccessActive: Boolean(profile.vault_admin_grant_active) ||
                (profile.vault_subscription_status === "active" && Boolean(profile.vault_subscription_expires_at) &&
                  new Date(profile.vault_subscription_expires_at).getTime() > Date.now()),
              vaultAccessSource: Boolean(profile.vault_admin_grant_active) ? "admin_grant" :
                (profile.vault_subscription_status === "active" && Boolean(profile.vault_subscription_expires_at) &&
                  new Date(profile.vault_subscription_expires_at).getTime() > Date.now())
                  ? "paystack_subscription" : "none",
          depositAllowed: false, withdrawalAllowed: false,
          accountTier: { id: ["silver","gold","bronze"].includes(profile.admin_account_tier) ? profile.admin_account_tier : "standard", name: ({standard:"Standard 🏦",silver:"Silver",gold:"Gold",bronze:"Bronze"} as Record<string,string>)[profile.admin_account_tier] ?? "Standard 🏦", source: profile.admin_account_tier ? "admin_assignment" : "default" },
          createdAt: profile.created_at,
        });
      } catch {
        return json({ error: "BANK_PROFILE_UNAVAILABLE" }, 503);
      }
    }

    if ((url.pathname === "/api/bank/signup-profile" || url.pathname === "/api/bank/profile") && request.method === "PUT") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const allowed = new Set(["firstName","lastName","address","phone","country","cityOfOrigin","dateOfBirth","occupation","acceptedTerms"]);
      if (Object.keys(body).some((key) => !allowed.has(key))) return json({ error: "INVALID_PROFILE_FIELDS" }, 400);
      const normalizeName = (value: unknown) => typeof value === "string" && value.trim().length > 0 &&
        value.trim().length <= 80 && /\p{L}/u.test(value) && !/[\p{Cc}\p{Cf}]/u.test(value)
        ? value.trim() : null;
      const firstName = normalizeName(body.firstName);
      const lastName = normalizeName(body.lastName);
      if (!firstName || !lastName) return json({ error: "FIRST_AND_LAST_NAME_REQUIRED" }, 400);
      const validText = (value: unknown, max: number) => typeof value === "string" &&
        value.trim().length > 0 && value.trim().length <= max && /[\p{L}\p{N}]/u.test(value) &&
        !/[\p{Cc}\p{Cf}]/u.test(value) ? value.trim() : null;
      const address = body.address === undefined ? undefined : validText(body.address, 1024);
      const phone = body.phone === undefined ? undefined :
        (typeof body.phone === "string" && /^\+?[0-9(). -]{7,32}$/.test(body.phone.trim()) ? body.phone.trim() : null);
      const country = body.country === undefined ? undefined : validText(body.country, 100);
      const cityOfOrigin = body.cityOfOrigin === undefined ? undefined : validText(body.cityOfOrigin, 100);
      const occupation = body.occupation === undefined ? undefined : validText(body.occupation, 1024);
      if ((body.address !== undefined && !address) || (body.phone !== undefined && !phone) ||
          (body.country !== undefined && !country) || (body.cityOfOrigin !== undefined && !cityOfOrigin) ||
          (body.occupation !== undefined && !occupation)) return json({ error: "INVALID_PROFILE_FIELD_VALUE" }, 400);
      let dateOfBirth: string | null | undefined;
      if (body.dateOfBirth !== undefined) {
        if (body.dateOfBirth === null || body.dateOfBirth === "") dateOfBirth = null;
        else if (typeof body.dateOfBirth === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.dateOfBirth)) {
          const parsed = new Date(`${body.dateOfBirth}T00:00:00.000Z`);
          if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== body.dateOfBirth ||
              body.dateOfBirth > new Date().toISOString().slice(0, 10)) return json({ error: "INVALID_DATE_OF_BIRTH" }, 400);
          dateOfBirth = body.dateOfBirth;
        } else return json({ error: "INVALID_DATE_OF_BIRTH" }, 400);
      }
      if ("acceptedTerms" in body && typeof body.acceptedTerms !== "boolean") return json({ error: "INVALID_ACCEPTED_TERMS" }, 400);

      let verifiedEmail: string | null;
      try {
        const identity = await getVerifiedClerkIdentity(claims.sub, env);
        verifiedEmail = identity?.email ?? null;
      } catch {
        return json({ error: "CLERK_IDENTITY_VERIFICATION_UNAVAILABLE" }, 503);
      }
      if (!verifiedEmail) return json({ error: "VERIFIED_PRIMARY_EMAIL_REQUIRED" }, 403);

      try {
        const result = await withCustomerWrite(env, claims.sub, async (client) => {
          // Idempotently provision a bank profile for verified Clerk users.
          // Existing profiles are never overwritten by this provisioning step.
          await client.query(
            "SELECT * FROM public.ensure_dutstar_customer_profile($1,$2,$3,$4,$5)",
            [claims.sub, verifiedEmail, firstName, lastName, body.acceptedTerms === true],
          );
          return client.query(
            `UPDATE public.bank_users
                SET first_name = $2, last_name = $3,
                    address = CASE WHEN $4 THEN $5 ELSE address END,
                    phone = CASE WHEN $6 THEN $7 ELSE phone END,
                    country = CASE WHEN $8 THEN $9 ELSE country END,
                    city_of_origin = CASE WHEN $10 THEN $11 ELSE city_of_origin END,
                    date_of_birth = CASE WHEN $12 THEN $13::date ELSE date_of_birth END,
                    occupation = CASE WHEN $14 THEN $15 ELSE occupation END,
                    profile_setup_completed_at = COALESCE(profile_setup_completed_at, now()),
                    accepted_terms_at = CASE WHEN $16 THEN COALESCE(accepted_terms_at, now()) ELSE accepted_terms_at END,
                    updated_at = now()
              WHERE id = $1 AND lower(email) = $17
              RETURNING id, email, customer_id, first_name, last_name, address, phone,
                country, city_of_origin, date_of_birth, occupation, profile_setup_completed_at,
                transfer_access_granted, (transaction_pin_hash IS NOT NULL) AS transaction_pin_configured,
                account_status, created_at`,
            [claims.sub, firstName, lastName,
             address !== undefined, address ?? null, phone !== undefined, phone ?? null,
             country !== undefined, country ?? null, cityOfOrigin !== undefined, cityOfOrigin ?? null,
             dateOfBirth !== undefined, dateOfBirth ?? null, occupation !== undefined, occupation ?? null,
             body.acceptedTerms === true, verifiedEmail],
          );
        });
        const user = result.rows[0];
        if (!user) return json({ error: "BANK_PROFILE_LINK_CONFLICT" }, 409);
        return json({
          id: user.id, email: user.email, customerId: user.customer_id,
          firstName: user.first_name, lastName: user.last_name, address: user.address,
          phone: user.phone, country: user.country, cityOfOrigin: user.city_of_origin,
          dateOfBirth: user.date_of_birth, occupation: user.occupation,
          profileSetupComplete: Boolean(user.profile_setup_completed_at),
          transferAccessGranted: Boolean(user.transfer_access_granted),
          transactionPinConfigured: Boolean(user.transaction_pin_configured),
          accountStatus: user.account_status, createdAt: user.created_at,
        });
      } catch {
        return json({ error: "BANK_PROFILE_UPDATE_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/transaction-pin" && request.method === "PUT") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: { pin?: unknown; currentPin?: unknown };
      try { body = await request.json() as typeof body; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (typeof body.pin !== "string" || !/^[0-9]{6}$/.test(body.pin) ||
          (body.currentPin !== undefined && (typeof body.currentPin !== "string" || !/^[0-9]{6}$/.test(body.currentPin)))) {
        return json({ error: "INVALID_TRANSACTION_PIN" }, 400);
      }
      try {
        const result = await withCustomerWrite(env, claims.sub, async (client) => {
          const selected = await client.query(
            `SELECT transaction_pin_hash, transaction_pin_failed_attempts, transaction_pin_locked_until
               FROM public.bank_users WHERE id = $1 FOR UPDATE`,
            [claims.sub],
          );
          const user = selected.rows[0];
          if (!user) return "missing_user" as const;
          if (user.transaction_pin_hash) {
            if (!body.currentPin) return "current_pin_required" as const;
            if (user.transaction_pin_locked_until && new Date(user.transaction_pin_locked_until).getTime() > Date.now()) {
              return "locked" as const;
            }
            const valid = await matchesTransactionPin(body.currentPin, String(user.transaction_pin_hash));
            if (!valid) {
              const attempts = Number(user.transaction_pin_failed_attempts ?? 0) + 1;
              const locked = attempts >= TRANSACTION_PIN_MAX_FAILURES;
              await client.query(
                `UPDATE public.bank_users
                    SET transaction_pin_failed_attempts = $2,
                        transaction_pin_locked_until = $3,
                        updated_at = now()
                  WHERE id = $1`,
                [claims.sub, locked ? 0 : attempts, locked ? new Date(Date.now() + TRANSACTION_PIN_LOCK_MS) : null],
              );
              return locked ? "locked" as const : "invalid" as const;
            }
          }
          const encoded = await hashTransactionPin(body.pin);
          await client.query(
            `UPDATE public.bank_users
                SET transaction_pin_hash = $2,
                    transaction_pin_failed_attempts = 0,
                    transaction_pin_locked_until = NULL,
                    updated_at = now()
              WHERE id = $1`,
            [claims.sub, encoded],
          );
          return "updated" as const;
        });
        if (result === "updated") return json({ configured: true });
        if (result === "current_pin_required") return json({ error: "CURRENT_PIN_REQUIRED" }, 400);
        if (result === "locked") return json({ error: "PIN_LOCKED", retryAfterSeconds: 900 }, 429);
        if (result === "invalid") return json({ error: "CURRENT_PIN_INCORRECT" }, 403);
        return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
      } catch { return json({ error: "TRANSACTION_PIN_UPDATE_UNAVAILABLE" }, 503); }
    }


    // Vault recovery requires a recent first-factor verification performed by Clerk.
    // The email OTP is issued and checked by Clerk; the Worker never generates or emails codes.
    if (
      (url.pathname === "/api/bank/vault/passcode-reset/complete-otp" ||
       url.pathname === "/api/bank/vault/passcode-reset/complete") &&
      request.method === "POST"
    ) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const firstFactorAge = Array.isArray(claims.fva) ? claims.fva[0] : undefined;
      if (typeof firstFactorAge !== "number" || firstFactorAge < 0 || firstFactorAge > 5) {
        return json({ error: "CLERK_EMAIL_OTP_REQUIRED" }, 403);
      }
      if (!env.SESSION_SECRET) return json({ error: "VAULT_SECURITY_NOT_CONFIGURED" }, 503);
      let body: { customerId?: unknown; newPasscode?: unknown; passcode?: unknown };
      try { body = await request.json() as typeof body; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const passcode = typeof body.newPasscode === "string" ? body.newPasscode : body.passcode;
      if (
        typeof passcode !== "string" || !/^\d{4}$/.test(passcode) ||
        (body.customerId !== undefined &&
          (typeof body.customerId !== "string" || !/^[A-Za-z0-9]{7}$/.test(body.customerId)))
      ) return json({ error: "INVALID_RECOVERY_INPUT" }, 400);
      try {
        const salt = randomBytes(16);
        const encoded = await new Promise<string>((resolve, reject) => {
          scryptCallback(`${passcode}:${env.SESSION_SECRET}`, salt, 64,
            (error, key) => error ? reject(error) : resolve(`scrypt$${salt.toString("hex")}$${(key as Buffer).toString("hex")}`));
        });
        const updated = await withCustomerWrite(env, claims.sub, async (client) => {
          const profile = await client.query(
            `SELECT customer_id FROM public.bank_users WHERE id = $1 FOR UPDATE`,
            [claims.sub],
          );
          if (!profile.rows[0]) return "not_found" as const;
          if (
            typeof body.customerId === "string" &&
            String(profile.rows[0].customer_id ?? "").toUpperCase() !== body.customerId.toUpperCase()
          ) return "customer_mismatch" as const;
          await client.query(
            `UPDATE public.bank_users
                SET vault_passcode_hash = $2,
                    vault_passcode_failed_attempts = 0,
                    vault_passcode_locked_until = NULL,
                    updated_at = now()
              WHERE id = $1`,
            [claims.sub, encoded],
          );
          await client.query("DELETE FROM public.bank_vault_sessions WHERE user_id = $1", [claims.sub]);
          // Remove legacy recovery records; Clerk is the sole OTP authority.
          await client.query("DELETE FROM public.bank_vault_passcode_reset_tokens WHERE user_id = $1", [claims.sub]);
          return "updated" as const;
        });
        if (updated === "not_found") return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        if (updated === "customer_mismatch") return json({ error: "CUSTOMER_ID_MISMATCH" }, 403);
        return json({ passcodeReset: true, sessionsRevoked: true, recoveryProvider: "clerk" });
      } catch {
        return json({ error: "VAULT_PASSCODE_RESET_FAILED" }, 503);
      }
    }

    if (url.pathname === "/api/bank/vault/passcode" && request.method === "PATCH") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
        return json({ error: "VAULT_SECURITY_NOT_CONFIGURED" }, 503);
      }
      const token = vaultSessionCredential(request);
      if (!token) return json({ error: "VAULT_SESSION_REQUIRED" }, 423);
      let body: { newPasscode?: unknown };
      try { body = await request.json() as typeof body; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (Object.keys(body).length !== 1 || typeof body.newPasscode !== "string" ||
          !/^\\d{4}$/.test(body.newPasscode)) {
        return json({ error: "INVALID_VAULT_PASSCODE" }, 400);
      }
      try {
        const tokenHash = await vaultSessionTokenHash(token);
        const result = await withCustomerWrite(env, claims.sub, async (client) => {
          const selected = await client.query(
            `SELECT vault_subscription_status,vault_subscription_expires_at,
                    EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
                             WHERE e.user_id=bank_users.id
                               AND (e.expires_at IS NULL OR e.expires_at > now())) AS admin_grant_active
               FROM public.bank_users WHERE id=$1 FOR UPDATE`,
            [claims.sub],
          );
          const user = selected.rows[0];
          if (!user) return "missing" as const;
          const session = await client.query(
            `SELECT 1 FROM public.bank_vault_sessions
              WHERE user_id=$1 AND token_hash=$2 AND expires_at > now() LIMIT 1`,
            [claims.sub,tokenHash],
          );
          if (!session.rowCount) return "expired" as const;
          const activeSubscription = user.vault_subscription_status === "active" &&
            Boolean(user.vault_subscription_expires_at) &&
            new Date(user.vault_subscription_expires_at).getTime() > Date.now();
          if (!activeSubscription && !user.admin_grant_active) return "not_entitled" as const;
          const salt = randomBytes(16);
          const derived = await new Promise<Buffer>((resolve,reject) => {
            scryptCallback(`${body.newPasscode as string}:${env.SESSION_SECRET}`,salt,64,
              (error,key) => error ? reject(error) : resolve(key as Buffer));
          });
          const encoded = "scrypt$" + salt.toString("hex") + "$" + derived.toString("hex");
          await client.query(
            `UPDATE public.bank_users SET vault_passcode_hash=$2,
               vault_passcode_failed_attempts=0,vault_passcode_locked_until=NULL,updated_at=now()
             WHERE id=$1`,
            [claims.sub,encoded],
          );
          await client.query("DELETE FROM public.bank_vault_sessions WHERE user_id=$1",[claims.sub]);
          return "updated" as const;
        });
        if (result === "missing") return json({ error: "BANK_ACCOUNT_NOT_FOUND" },404);
        if (result === "expired") return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" },423);
        if (result === "not_entitled") return json({ error: "PRIVATE_VAULT_ACCESS_REQUIRED" },403);
        return jsonWithHeaders({ configured: true, sessionsRevoked: true },
          200,{ "set-cookie": vaultDeviceCookie(null) });
      } catch { return json({ error: "VAULT_PASSCODE_UPDATE_UNAVAILABLE" },503); }
    }

    if (url.pathname === "/api/bank/vault/status" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      if (!env.SESSION_SECRET) return json({ error: "VAULT_SECURITY_NOT_CONFIGURED" }, 503);
      let body: { passcode?: unknown };
      try { body = await request.json() as typeof body; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (typeof body.passcode !== "string" || !/^\d{4}$/.test(body.passcode)) {
        return json({ error: "INVALID_VAULT_PASSCODE" }, 400);
      }
      try {
        const salt = randomBytes(16);
        const derived = await new Promise<Buffer>((resolve, reject) => {
          scryptCallback(`${body.passcode as string}:${env.SESSION_SECRET}`, salt, 64,
            (error, key) => error ? reject(error) : resolve(key as Buffer));
        });
        const encoded = "scrypt$" + salt.toString("hex") + "$" + derived.toString("hex");
        const initialized = await withCustomerWrite(env, claims.sub, async (client) => {
          const selected = await client.query(
            "SELECT vault_passcode_hash FROM public.bank_users WHERE id = $1 FOR UPDATE",
            [claims.sub],
          );
          if (!selected.rows[0]) return "missing" as const;
          if (selected.rows[0].vault_passcode_hash) return "already_configured" as const;
          await client.query(
            `UPDATE public.bank_users
                SET vault_passcode_hash = $2,
                    vault_passcode_failed_attempts = 0,
                    vault_passcode_locked_until = NULL,
                    updated_at = now()
              WHERE id = $1`,
            [claims.sub, encoded],
          );
          await client.query(
            `INSERT INTO public.bank_audit_logs (actor_user_id, target_user_id, action, reason)
             VALUES ($1, $1, 'initialize_private_vault',
                     'Member initialized their separate four-digit private vault passcode.')`,
            [claims.sub],
          );
          return "initialized" as const;
        });
        if (initialized === "missing") return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        if (initialized === "already_configured") {
          return json({ error: "VAULT_ALREADY_CONFIGURED", message: "Unlock your Vault to change its passcode." }, 409);
        }
        return json({
          configured: true,
          subscriptionStatus: "inactive",
          subscriptionActive: false,
          adminGrantActive: false,
          accessActive: false,
          accessSource: "none",
          requestedAt: null,
          expiresAt: null,
          planCode: null,
          amountMinor: null,
          paymentStatus: "none",
          paymentReference: null,
          autoRenew: false,
          renewalManagementReady: false,
        });
      } catch (error) {
        console.error("DUTSTAR_VAULT_INITIALIZATION_FAILED", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "VAULT_INITIALIZATION_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/vault/status" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const status = await withCustomerRead(env, claims.sub, async (client) => {
          const selected = await client.query(
            `SELECT vault_passcode_hash, vault_subscription_status,
                    vault_subscription_requested_at, vault_subscription_expires_at,
                    vault_subscription_plan, vault_subscription_amount_minor,
                    vault_subscription_payment_status, vault_subscription_payment_reference,
                    vault_subscription_auto_renew, vault_paystack_subscription_code
               FROM public.bank_users WHERE id = $1 LIMIT 1`,
            [claims.sub],
          );
          const user = selected.rows[0];
          if (!user) return null;

          const now = Date.now();
          const expiresAt = user.vault_subscription_expires_at
            ? new Date(user.vault_subscription_expires_at)
            : null;
          const legacyManualRequest = user.vault_subscription_status === "pending" &&
            user.vault_subscription_payment_status !== "pending" &&
            user.vault_subscription_payment_status !== "success";
          let subscriptionStatus = legacyManualRequest
            ? "inactive"
            : ["inactive", "pending", "active", "rejected", "expired"].includes(user.vault_subscription_status)
              ? user.vault_subscription_status
              : "inactive";
          if (subscriptionStatus === "active" && expiresAt && expiresAt.getTime() <= now) {
            subscriptionStatus = "expired";
          }

          const entitlement = await client.query(
            `SELECT 1 FROM public.bank_vault_admin_entitlements
              WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > now()) LIMIT 1`,
            [claims.sub],
          );
          const adminGrantActive = entitlement.rowCount > 0;
          const subscriptionActive = subscriptionStatus === "active" &&
            Boolean(expiresAt && expiresAt.getTime() > now);
          const accessSource = adminGrantActive
            ? "admin_grant"
            : subscriptionActive ? "paystack_subscription" : "none";
          const paymentStatus = ["pending", "failed", "success"].includes(user.vault_subscription_payment_status)
            ? user.vault_subscription_payment_status : "none";
          const autoRenew = paymentStatus === "success" && Boolean(user.vault_subscription_auto_renew);
          return {
            configured: Boolean(user.vault_passcode_hash),
            subscriptionStatus,
            subscriptionActive,
            adminGrantActive,
            accessActive: accessSource !== "none",
            accessSource,
            requestedAt: legacyManualRequest || !user.vault_subscription_requested_at
              ? null : new Date(user.vault_subscription_requested_at).toISOString(),
            expiresAt: expiresAt?.toISOString() ?? null,
            planCode: legacyManualRequest ? null : user.vault_subscription_plan ?? null,
            amountMinor: legacyManualRequest ? null :
              user.vault_subscription_amount_minor === null ? null : String(user.vault_subscription_amount_minor),
            paymentStatus,
            paymentReference: user.vault_subscription_payment_reference ?? null,
            autoRenew,
            renewalManagementReady: autoRenew && Boolean(user.vault_paystack_subscription_code),
          };
        });
        if (!status) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        return json(status);
      } catch (error) {
        console.error("DUTSTAR_VAULT_STATUS_UNAVAILABLE", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "VAULT_STATUS_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/vault/session" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const token = cookieValue(request, VAULT_DEVICE_COOKIE);
      if (!token || token.length < 32 || token.length > 128) {
        return json({ active: false, expiresAt: null });
      }
      try {
        const tokenHash = await vaultSessionTokenHash(token);
        const session = await withCustomerRead(env, claims.sub, async (client) => {
          const result = await client.query(
            `SELECT s.expires_at
               FROM public.bank_vault_sessions s
              WHERE s.user_id = $1 AND s.token_hash = $2
                AND s.expires_at > now()
              LIMIT 1`,
            [claims.sub, tokenHash],
          );
          return result.rows[0] ?? null;
        });
        return session
          ? json({ active: true, expiresAt: new Date(session.expires_at).toISOString() })
          : json({ active: false, expiresAt: null });
      } catch {
        return json({ error: "VAULT_SESSION_STATUS_UNAVAILABLE" }, 503);
      }
    }

    if ((url.pathname === "/api/bank/vault/unlock" || url.pathname === "/api/bank/vault/session") && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      if (!env.SESSION_SECRET) return json({ error: "VAULT_SECURITY_NOT_CONFIGURED" }, 503);
      let body: { passcode?: unknown; rememberDevice?: unknown };
      try { body = await request.json() as typeof body; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (typeof body.passcode !== "string" || !/^\d{4}$/.test(body.passcode) ||
          (body.rememberDevice !== undefined && typeof body.rememberDevice !== "boolean")) {
        return json({ error: "INVALID_VAULT_PASSCODE" }, 400);
      }
      try {
        const result = await withCustomerWrite(env, claims.sub, async (client) => {
          const selected = await client.query(
            `SELECT vault_passcode_hash, vault_passcode_failed_attempts, vault_passcode_locked_until
               FROM public.bank_users WHERE id = $1 FOR UPDATE`,
            [claims.sub],
          );
          const user = selected.rows[0];
          if (!user) return { status: "missing" as const };
          const now = Date.now();
          if (user.vault_passcode_locked_until && new Date(user.vault_passcode_locked_until).getTime() > now) {
            return { status: "locked" as const };
          }
          if (!user.vault_passcode_hash) return { status: "not_configured" as const };
          // PIN unlock establishes a short-lived authenticated Vault session.
          // Paid subscription/admin entitlement is checked separately by premium
          // Vault APIs, so customers can enter the workspace and view plans first.
          const parts = String(user.vault_passcode_hash).split("$");
          if (parts.length !== 3 || parts[0] !== "scrypt" ||
              !/^[a-f0-9]{32}$/.test(parts[1]) || !/^[a-f0-9]{128}$/.test(parts[2])) {
            return { status: "invalid_hash" as const };
          }
          const actual = await new Promise<Buffer>((resolve, reject) => {
            scryptCallback(`${body.passcode as string}:${env.SESSION_SECRET}`,
              Buffer.from(parts[1], "hex"), 64, (error, key) => error ? reject(error) : resolve(key as Buffer));
          });
          const expected = Buffer.from(parts[2], "hex");
          const valid = actual.length === expected.length && timingSafeEqual(actual, expected);
          if (!valid) {
            const attempts = Number(user.vault_passcode_failed_attempts ?? 0) + 1;
            const locked = attempts >= 5;
            await client.query(
              `UPDATE public.bank_users
                  SET vault_passcode_failed_attempts = $2,
                      vault_passcode_locked_until = $3, updated_at = now()
                WHERE id = $1`,
              [claims.sub, locked ? 0 : attempts, locked ? new Date(now + 15 * 60_000) : null],
            );
            return { status: locked ? "locked" as const : "invalid" as const };
          }
          const tokenBytes = randomBytes(32);
          const token = tokenBytes.toString("base64url");
          const tokenHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
          const hashHex = Array.from(new Uint8Array(tokenHash), (b) => b.toString(16).padStart(2, "0")).join("");
          const expiresAt = new Date(now + (body.rememberDevice === true ? 7 * 24 * 60 * 60_000 : 15 * 60_000));
          await client.query("DELETE FROM public.bank_vault_sessions WHERE user_id = $1", [claims.sub]);
          await client.query(
            `INSERT INTO public.bank_vault_sessions (user_id, token_hash, expires_at)
             VALUES ($1, $2, $3)`,
            [claims.sub, hashHex, expiresAt],
          );
          await client.query(
            `UPDATE public.bank_users SET vault_passcode_failed_attempts = 0,
                    vault_passcode_locked_until = NULL, updated_at = now() WHERE id = $1`,
            [claims.sub],
          );
          return { status: "valid" as const, token, expiresAt: expiresAt.toISOString() };
        });
        if (result.status === "valid") {
          const rememberedDevice = body.rememberDevice === true;
          return jsonWithHeaders({
            sessionToken: rememberedDevice ? null : result.token,
            expiresAt: result.expiresAt,
            rememberedDevice,
          }, 200, { "set-cookie": vaultDeviceCookie(rememberedDevice ? result.token : null) });
        }
        if (result.status === "missing") return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        if (result.status === "not_configured") return json({ error: "VAULT_PASSCODE_NOT_CONFIGURED" }, 409);
        if (result.status === "locked") return json({ error: "VAULT_PASSCODE_LOCKED", retryAfterSeconds: 900 }, 429);
        if (result.status === "invalid_hash") return json({ error: "VAULT_CREDENTIALS_UNAVAILABLE" }, 503);
        return json({ error: "VAULT_PASSCODE_INCORRECT" }, 403);
      } catch { return json({ error: "VAULT_SESSION_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/vault/session/lock" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const token = vaultSessionCredential(request);
      if (!token) return jsonWithHeaders({ locked: true }, 200, { "set-cookie": vaultDeviceCookie(null) });
      try {
        const tokenHash = await vaultSessionTokenHash(token);
        await withCustomerWrite(env, claims.sub, async (client) => {
          await client.query("DELETE FROM public.bank_vault_sessions WHERE user_id = $1 AND token_hash = $2",
            [claims.sub, tokenHash]);
        });
        return jsonWithHeaders({ locked: true }, 200, { "set-cookie": vaultDeviceCookie(null) });
      } catch { return json({ error: "VAULT_SESSION_LOCK_UNAVAILABLE" }, 503); }
    }


    // Private Vault transaction notes: encrypted at rest and available only to an
    // authenticated customer with an active Vault session and current entitlement.
    if (url.pathname === "/api/bank/vault/transaction-notes" &&
        ["GET", "PUT", "DELETE"].includes(request.method)) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      if (!env.SESSION_SECRET) return json({ error: "VAULT_SECURITY_NOT_CONFIGURED" }, 503);
      const token = vaultSessionCredential(request);
      if (!token) return json({ error: "VAULT_SESSION_REQUIRED" }, 423);
      const transactionId = url.searchParams.get("transactionId") ?? "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(transactionId)) {
        return json({ error: "INVALID_TRANSACTION_ID" }, 400);
      }
      try {
        const tokenHash = await vaultSessionTokenHash(token);
        const sessionValid = await withCustomerRead(env, claims.sub, async (client) => {
          const result = await client.query(
            `SELECT 1
               FROM public.bank_vault_sessions s
               JOIN public.bank_users u ON u.id = s.user_id
              WHERE s.user_id = $1 AND s.token_hash = $2 AND s.expires_at > now()
                AND ((u.vault_subscription_status = 'active' AND u.vault_subscription_expires_at > now())
                  OR EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
                              WHERE e.user_id = $1 AND (e.expires_at IS NULL OR e.expires_at > now())))
              LIMIT 1`,
            [claims.sub, tokenHash],
          );
          return result.rowCount === 1;
        });
        if (!sessionValid) return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);

        if (request.method === "GET") {
          const result = await withCustomerRead(env, claims.sub, async (client) => client.query(
            `SELECT note, updated_at FROM public.bank_vault_transaction_notes
              WHERE user_id = $1 AND transaction_id = $2 LIMIT 1`,
            [claims.sub, transactionId],
          ));
          if (!result.rows[0]) return json({ note: null, updatedAt: null });
          const note = await decryptVaultNote(String(result.rows[0].note), claims.sub, transactionId, env.SESSION_SECRET);
          return json({ note, updatedAt: result.rows[0].updated_at });
        }

        if (request.method === "PUT") {
          let body: { note?: unknown };
          try { body = await request.json() as typeof body; }
          catch { return json({ error: "INVALID_JSON" }, 400); }
          if (Object.keys(body).length !== 1 || typeof body.note !== "string" ||
              body.note.length > 5000 || body.note.trim().length === 0) {
            return json({ error: "INVALID_VAULT_NOTE" }, 400);
          }
          const encrypted = await encryptVaultNote(body.note, claims.sub, transactionId, env.SESSION_SECRET);
          const result = await withCustomerWrite(env, claims.sub, async (client) => {
            const owned = await client.query(
              `SELECT 1 FROM public.bank_transactions
                WHERE id = $1 AND (from_user_id = $2 OR to_user_id = $2 OR initiated_by_user_id = $2)
                LIMIT 1`,
              [transactionId, claims.sub],
            );
            if (!owned.rows[0]) return false;
            await client.query(
              `INSERT INTO public.bank_vault_transaction_notes (id, user_id, transaction_id, note, created_at, updated_at)
               VALUES ($1, $2, $3, $4, now(), now())
               ON CONFLICT (user_id, transaction_id)
               DO UPDATE SET note = EXCLUDED.note, updated_at = now()`,
              [crypto.randomUUID(), claims.sub, transactionId, encrypted],
            );
            return true;
          });
          if (!result) return json({ error: "TRANSACTION_NOT_FOUND" }, 404);
          return json({ saved: true });
        }

        const deleted = await withCustomerWrite(env, claims.sub, async (client) => {
          const result = await client.query(
            "DELETE FROM public.bank_vault_transaction_notes WHERE user_id = $1 AND transaction_id = $2",
            [claims.sub, transactionId],
          );
          return (result.rowCount ?? 0) > 0;
        });
        return json({ deleted });
      } catch {
        return json({ error: "VAULT_TRANSACTION_NOTE_UNAVAILABLE" }, 503);
      }
    }

    // Vault-gated notification and receipt preferences.
    if (url.pathname === "/api/bank/vault/transfer-email-alert" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          "SELECT vault_email_alerts_enabled FROM public.bank_users WHERE id=$1 LIMIT 1",
          [claims.sub],
        ));
        if (!result.rows[0]) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        return json({ enabled: result.rows[0].vault_email_alerts_enabled !== false });
      } catch { return json({ error: "VAULT_EMAIL_PREFERENCES_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/vault/email-preferences" &&
        (request.method === "GET" || request.method === "PATCH")) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const token = vaultSessionCredential(request);
      if (!token || !(await hasActiveVaultSession(env, claims.sub, token))) {
        return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);
      }
      if (request.method === "GET") {
        try {
          const result = await withCustomerRead(env, claims.sub, (client) => client.query(
            "SELECT vault_email_alerts_enabled FROM public.bank_users WHERE id=$1 LIMIT 1",
            [claims.sub],
          ));
          if (!result.rows[0]) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
          return json({ transactionEmailAlertsEnabled: result.rows[0].vault_email_alerts_enabled !== false });
        } catch { return json({ error: "VAULT_EMAIL_PREFERENCES_UNAVAILABLE" }, 503); }
      }
      let body: { transactionEmailAlertsEnabled?: unknown };
      try { body = await request.json() as typeof body; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (Object.keys(body).length !== 1 || typeof body.transactionEmailAlertsEnabled !== "boolean") {
        return json({ error: "INVALID_EMAIL_PREFERENCES" }, 400);
      }
      try {
        const sessionHash = await vaultSessionTokenHash(token);
        const updated = await withCustomerWrite(env, claims.sub, async (client) => {
          if (!(await hasActiveVaultSessionForClient(client, claims.sub!, sessionHash))) return false;
          await client.query(
            "UPDATE public.bank_users SET vault_email_alerts_enabled=$2,updated_at=now() WHERE id=$1",
            [claims.sub,body.transactionEmailAlertsEnabled],
          );
          await client.query(
            `INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
             VALUES ($1,$1,'update_transfer_email_preferences','Customer updated Private Vault transaction email alert preference.')`,
            [claims.sub],
          );
          return true;
        });
        if (!updated) return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);
        return json({ transactionEmailAlertsEnabled: body.transactionEmailAlertsEnabled });
      } catch { return json({ error: "VAULT_EMAIL_PREFERENCES_UPDATE_FAILED" }, 503); }
    }

    if (url.pathname === "/api/bank/vault/receipt-preference" &&
        (request.method === "GET" || request.method === "PATCH")) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const token = vaultSessionCredential(request);
      if (!token || !(await hasActiveVaultSession(env, claims.sub, token))) {
        return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);
      }
      const supportedTemplates = new Set([
        "standard","bank_payment","transfer_journey","transfer_ledger","settlement_statement",
        "editorial_ledger","transfer_ledger_columnar","settlement_ledger","reconciliation_statement",
        "settlement_timeline","archival_statement",
      ]);
      if (request.method === "GET") {
        try {
          const result = await withCustomerRead(env, claims.sub, (client) => client.query(
            "SELECT preferred_receipt_template FROM public.bank_users WHERE id=$1 LIMIT 1",
            [claims.sub],
          ));
          if (!result.rows[0]) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
          return json({ preferredReceiptTemplate: result.rows[0].preferred_receipt_template || "standard" });
        } catch { return json({ error: "RECEIPT_PREFERENCE_UNAVAILABLE" }, 503); }
      }
      let body: { preferredReceiptTemplate?: unknown };
      try { body = await request.json() as typeof body; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (Object.keys(body).length !== 1 || typeof body.preferredReceiptTemplate !== "string" ||
          !supportedTemplates.has(body.preferredReceiptTemplate)) {
        return json({ error: "INVALID_RECEIPT_TEMPLATE" }, 400);
      }
      try {
        const sessionHash = await vaultSessionTokenHash(token);
        const updated = await withCustomerWrite(env, claims.sub, async (client) => {
          if (!(await hasActiveVaultSessionForClient(client, claims.sub!, sessionHash))) return false;
          await client.query(
            "UPDATE public.bank_users SET preferred_receipt_template=$2,updated_at=now() WHERE id=$1",
            [claims.sub,body.preferredReceiptTemplate],
          );
          await client.query(
            `INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
             VALUES ($1,$1,'update_transfer_receipt_preference','Customer changed the default receipt template.')`,
            [claims.sub],
          );
          return true;
        });
        if (!updated) return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);
        return json({ preferredReceiptTemplate: body.preferredReceiptTemplate });
      } catch { return json({ error: "RECEIPT_PREFERENCE_UPDATE_FAILED" }, 503); }
    }

    if (url.pathname === "/api/bank/push/preferences" &&
        (request.method === "GET" || request.method === "PATCH")) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      if (request.method === "GET") {
        try {
          const result = await withCustomerRead(env, claims.sub, (client) => client.query(
            `SELECT push_transfer_alerts_enabled,push_wallet_alerts_enabled,push_security_alerts_enabled
               FROM public.bank_users WHERE id=$1 LIMIT 1`,
            [claims.sub],
          ));
          if (!result.rows[0]) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
          return json({
            transferEnabled: result.rows[0].push_transfer_alerts_enabled !== false,
            walletEnabled: result.rows[0].push_wallet_alerts_enabled !== false,
            securityEnabled: result.rows[0].push_security_alerts_enabled !== false,
          });
        } catch { return json({ error: "PUSH_PREFERENCES_UNAVAILABLE" }, 503); }
      }
      const token = vaultSessionCredential(request);
      if (!token || !(await hasActiveVaultSession(env, claims.sub, token))) {
        return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);
      }
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const keys = Object.keys(body);
      if (!keys.length || keys.some((key) => !["transferEnabled","walletEnabled","securityEnabled"].includes(key)) ||
          keys.some((key) => typeof body[key] !== "boolean")) {
        return json({ error: "INVALID_PUSH_PREFERENCES" }, 400);
      }
      try {
        const sessionHash = await vaultSessionTokenHash(token);
        const result = await withCustomerWrite(env, claims.sub, async (client) => {
          if (!(await hasActiveVaultSessionForClient(client, claims.sub!, sessionHash))) return null;
          const updated = await client.query(
            `UPDATE public.bank_users SET
              push_transfer_alerts_enabled=coalesce($2,push_transfer_alerts_enabled),
              push_wallet_alerts_enabled=coalesce($3,push_wallet_alerts_enabled),
              push_security_alerts_enabled=coalesce($4,push_security_alerts_enabled),
              updated_at=now() WHERE id=$1
             RETURNING push_transfer_alerts_enabled,push_wallet_alerts_enabled,push_security_alerts_enabled`,
            [claims.sub,body.transferEnabled ?? null,body.walletEnabled ?? null,body.securityEnabled ?? null],
          );
          await client.query(
            `INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
             VALUES ($1,$1,'update_push_notification_preferences','Customer updated push notification category preferences.')`,
            [claims.sub],
          );
          const row = updated.rows[0];
          return row ? {
            transferEnabled: row.push_transfer_alerts_enabled !== false,
            walletEnabled: row.push_wallet_alerts_enabled !== false,
            securityEnabled: row.push_security_alerts_enabled !== false,
          } : null;
        });
        if (!result) return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);
        return json(result);
      } catch { return json({ error: "PUSH_PREFERENCES_UPDATE_FAILED" }, 503); }
    }

    if (url.pathname === "/api/bank/push/config" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      return json({ configured: false, provider: "unavailable", publicKey: null });
    }

    // Customer receipt preferences are Private Vault data: require the same active
    // Vault session and paid/admin entitlement as other private Vault services.
    if ((url.pathname === "/api/bank/receipt-preferences") &&
        (request.method === "GET" || request.method === "PATCH")) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const token = vaultSessionCredential(request);
      if (!token) return json({ error: "VAULT_SESSION_REQUIRED" }, 423);
      let body: Record<string, unknown> = {};
      if (request.method === "PATCH") {
        try { body = await request.json() as Record<string, unknown>; }
        catch { return json({ error: "INVALID_JSON" }, 400); }
        const allowed = ["standard", "bank_payment", "transfer_journey", "transfer_ledger",
          "settlement_statement", "editorial_ledger", "transfer_ledger_columnar",
          "settlement_ledger", "reconciliation_statement", "settlement_timeline", "archival_statement"];
        if (Object.keys(body).length !== 1 || !allowed.includes(String(body.preferredTemplate))) {
          return json({ error: "INVALID_RECEIPT_TEMPLATE" }, 400);
        }
      }
      try {
        const tokenHash = await vaultSessionTokenHash(token);
        const sessionValid = await withCustomerRead(env, claims.sub, async (client) => {
          const result = await client.query(
            `SELECT 1
               FROM public.bank_vault_sessions s
               JOIN public.bank_users u ON u.id = s.user_id
              WHERE s.user_id = $1 AND s.token_hash = $2 AND s.expires_at > now()
                AND ((u.vault_subscription_status = 'active' AND u.vault_subscription_expires_at > now())
                  OR EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
                              WHERE e.user_id = $1 AND (e.expires_at IS NULL OR e.expires_at > now())))
              LIMIT 1`,
            [claims.sub, tokenHash],
          );
          return result.rowCount === 1;
        });
        if (!sessionValid) return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);

        if (request.method === "GET") {
          const result = await withCustomerRead(env, claims.sub, (client) => client.query(
            "SELECT preferred_receipt_template FROM public.bank_users WHERE id = $1 LIMIT 1",
            [claims.sub],
          ));
          const row = result.rows[0];
          if (!row) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
          const allowed = ["standard", "bank_payment", "transfer_journey", "transfer_ledger",
            "settlement_statement", "editorial_ledger", "transfer_ledger_columnar",
            "settlement_ledger", "reconciliation_statement", "settlement_timeline", "archival_statement"];
          const preferredTemplate = allowed.includes(String(row.preferred_receipt_template))
            ? String(row.preferred_receipt_template) : "standard";
          return json({ preferredTemplate });
        }

        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `UPDATE public.bank_users SET preferred_receipt_template = $2, updated_at = now()
            WHERE id = $1 RETURNING preferred_receipt_template`,
          [claims.sub, body.preferredTemplate],
        ));
        if (!result.rows[0]) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        return json({ preferredTemplate: result.rows[0].preferred_receipt_template });
      } catch {
        return json({ error: request.method === "GET" ? "RECEIPT_PREFERENCES_UNAVAILABLE" : "RECEIPT_PREFERENCES_UPDATE_FAILED" }, 503);
      }
    }


    // Private Vault wallet controls are customer-scoped and require both an active
    // Vault session and a current paid/admin entitlement. RLS prevents changes to
    // wallets carrying an administrative restriction.
    const vaultWalletControlMatch = url.pathname.match(/^\/api\/bank\/vault\/wallet-controls(?:\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))?$/i);
    if (vaultWalletControlMatch &&
        ((request.method === "GET" && !vaultWalletControlMatch[1]) ||
         (request.method === "PATCH" && !!vaultWalletControlMatch[1]))) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const token = vaultSessionCredential(request);
      if (!token) return json({ error: "VAULT_SESSION_REQUIRED" }, 423);

      let body: Record<string, unknown> = {};
      if (request.method === "PATCH") {
        try { body = await request.json() as Record<string, unknown>; }
        catch { return json({ error: "INVALID_JSON" }, 400); }
        const allowedKeys = ["transfersEnabled", "depositsEnabled", "withdrawalsEnabled", "futureTransferMode"];
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).length === 0 ||
            Object.keys(body).some((key) => !allowedKeys.includes(key)) ||
            ["transfersEnabled", "depositsEnabled", "withdrawalsEnabled"].some((key) =>
              Object.prototype.hasOwnProperty.call(body, key) && typeof body[key] !== "boolean") ||
            (Object.prototype.hasOwnProperty.call(body, "futureTransferMode") &&
              !["successful", "pending", "failed"].includes(String(body.futureTransferMode)))) {
          return json({ error: "INVALID_WALLET_CONTROL_INPUT" }, 400);
        }
      }

      try {
        const tokenHash = await vaultSessionTokenHash(token);
        const sessionValid = await withCustomerRead(env, claims.sub, async (client) => {
          const result = await client.query(
            `SELECT 1
               FROM public.bank_vault_sessions s
               JOIN public.bank_users u ON u.id = s.user_id
              WHERE s.user_id = $1 AND s.token_hash = $2 AND s.expires_at > now()
                AND ((u.vault_subscription_status = 'active' AND u.vault_subscription_expires_at > now())
                  OR EXISTS (SELECT 1 FROM public.bank_vault_admin_entitlements e
                              WHERE e.user_id = $1 AND (e.expires_at IS NULL OR e.expires_at > now())))
              LIMIT 1`,
            [claims.sub, tokenHash],
          );
          return result.rowCount === 1;
        });
        if (!sessionValid) return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);

        const walletId = vaultWalletControlMatch[1];
        if (request.method === "GET") {
          const result = await withCustomerRead(env, claims.sub, (client) => client.query(
            `SELECT id, currency, transfers_enabled, deposits_enabled, withdrawals_enabled, future_transfer_mode
               FROM public.bank_wallets WHERE user_id = $1 ORDER BY currency ASC`,
            [claims.sub],
          ));
          return json(result.rows.map((row) => ({
            walletId: row.id,
            currency: row.currency,
            transfersEnabled: row.transfers_enabled === true,
            depositsEnabled: row.deposits_enabled === true,
            withdrawalsEnabled: row.withdrawals_enabled === true,
            futureTransferMode: ["successful", "pending", "failed"].includes(String(row.future_transfer_mode))
              ? String(row.future_transfer_mode) : "successful",
          })));
        }

        const updated = await withCustomerWrite(env, claims.sub, async (client) => {
          const result = await client.query(
            `UPDATE public.bank_wallets
                SET transfers_enabled = COALESCE($3, transfers_enabled),
                    deposits_enabled = COALESCE($4, deposits_enabled),
                    withdrawals_enabled = COALESCE($5, withdrawals_enabled),
                    future_transfer_mode = COALESCE($6, future_transfer_mode),
                    updated_at = now()
              WHERE id = $1 AND user_id = $2 AND status = 'active'
                AND restriction_reason IS NULL AND restricted_at IS NULL
                AND restricted_by_user_id IS NULL
              RETURNING id, currency, transfers_enabled, deposits_enabled, withdrawals_enabled, future_transfer_mode`,
            [walletId, claims.sub, body.transfersEnabled ?? null, body.depositsEnabled ?? null,
              body.withdrawalsEnabled ?? null, body.futureTransferMode ?? null],
          );
          if (result.rows[0]) return { kind: "updated" as const, row: result.rows[0] };
          const existing = await client.query(
            `SELECT status, restriction_reason, restricted_at, restricted_by_user_id
               FROM public.bank_wallets WHERE id = $1 AND user_id = $2 LIMIT 1`,
            [walletId, claims.sub],
          );
          return existing.rows[0] ? { kind: "restricted" as const } : { kind: "not_found" as const };
        });
        if (updated.kind === "not_found") return json({ error: "WALLET_NOT_FOUND" }, 404);
        if (updated.kind === "restricted") return json({ error: "WALLET_RESTRICTED" }, 403);
        const row = updated.row;
        return json({
          walletId: row.id,
          currency: row.currency,
          transfersEnabled: row.transfers_enabled === true,
          depositsEnabled: row.deposits_enabled === true,
          withdrawalsEnabled: row.withdrawals_enabled === true,
          futureTransferMode: ["successful", "pending", "failed"].includes(String(row.future_transfer_mode))
            ? String(row.future_transfer_mode) : "successful",
        });
      } catch {
        return json({ error: request.method === "GET" ? "VAULT_WALLET_CONTROLS_UNAVAILABLE" : "VAULT_WALLET_CONTROL_UPDATE_FAILED" }, 503);
      }
    }

    if (url.pathname === "/api/bank/exchange-rates/quote" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const sourceCurrency = url.searchParams.get("sourceCurrency") ?? "";
      const destinationCurrency = url.searchParams.get("destinationCurrency") ?? "";
      const currencies = new Set(["USD","EUR","GBP","NGN","CAD","AUD"]);
      if (!currencies.has(sourceCurrency) || !currencies.has(destinationCurrency)) {
        return json({ error: "INVALID_CURRENCY_PAIR" }, 400);
      }
      if (sourceCurrency === destinationCurrency) {
        return json({ sourceCurrency,destinationCurrency,rate:"1.0000000000",provider:"DUTSTAR",checkedAt:new Date().toISOString() });
      }
      try {
        let rows: Array<{ source_currency: string; destination_currency: string; rate: string | number; updated_at: string | Date }>;
        if (env.SUPABASE_EXCHANGE_RATES_ENABLED === "true") {
          if (claims.role !== "authenticated") return json({ error: "SUPABASE_AUTH_CLAIM_NOT_CONFIGURED" }, 503);
          const token = request.headers.get("authorization")?.slice(7).trim() ?? "";
          if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY || !token) {
            return json({ error: "SUPABASE_DATA_API_NOT_CONFIGURED" }, 503);
          }
          rows = await fetchExchangeRatesFromSupabase({
            supabaseUrl: env.SUPABASE_URL,
            publishableKey: env.SUPABASE_PUBLISHABLE_KEY,
            clerkSessionToken: token,
          });
        } else {
          const result = await withCustomerRead(env, claims.sub, (client) => client.query(
            `SELECT source_currency,destination_currency,rate::text,updated_at
               FROM public.bank_exchange_rates
              WHERE (source_currency=$1 AND destination_currency=$2)
                 OR (source_currency=$2 AND destination_currency=$1)
              ORDER BY updated_at DESC LIMIT 2`,
            [sourceCurrency,destinationCurrency],
          ));
          rows = result.rows;
        }
        const direct = rows.find(row => row.source_currency === sourceCurrency && row.destination_currency === destinationCurrency);
        const inverse = rows.find(row => row.source_currency === destinationCurrency && row.destination_currency === sourceCurrency);
        if (direct) return json({
          sourceCurrency,destinationCurrency,rate:String(direct.rate),provider:"DUTSTAR rate table",
          checkedAt:new Date(direct.updated_at).toISOString(),
        });
        if (inverse) {
          const value = Number(inverse.rate);
          if (!Number.isFinite(value) || value <= 0) return json({ error: "EXCHANGE_RATE_UNAVAILABLE" }, 503);
          return json({
            sourceCurrency,destinationCurrency,rate:(1/value).toFixed(10),provider:"DUTSTAR inverse rate",
            checkedAt:new Date(inverse.updated_at).toISOString(),
          });
        }
        return json({ error: "EXCHANGE_RATE_UNAVAILABLE" }, 503);
      } catch { return json({ error: "EXCHANGE_RATES_UNAVAILABLE" }, 503); }
    }

    if ((url.pathname === "/api/bank/international-transfer-requests") &&
        (request.method === "GET" || request.method === "POST")) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      return json({
        error: "INTERNATIONAL_TRANSFERS_RETIRED",
        message: "International bank transfers and external payouts are not available. DUTSTAR only records internal-ledger requests.",
      }, 410);
    }

    // Exchange-rate table is customer-readable; rates are informational only.
    // No conversion or balance mutation is performed by this endpoint.
    if (url.pathname === "/api/bank/exchange-rates" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);

      // Opt-in only after Supabase Third-Party Auth and the matching RLS
      // policy have been configured. Never fall back to Hyperdrive on failure:
      // that would hide a broken Data API cutover and weaken the test signal.
      if (env.SUPABASE_EXCHANGE_RATES_ENABLED === "true") {
        if (claims.role !== "authenticated") {
          return json({ error: "SUPABASE_AUTH_CLAIM_NOT_CONFIGURED" }, 503);
        }
        const token = request.headers.get("authorization")?.slice(7).trim() ?? "";
        if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY || !token) {
          return json({ error: "SUPABASE_DATA_API_NOT_CONFIGURED" }, 503);
        }
        try {
          const rows = await fetchExchangeRatesFromSupabase({
            supabaseUrl: env.SUPABASE_URL,
            publishableKey: env.SUPABASE_PUBLISHABLE_KEY,
            clerkSessionToken: token,
          });
          return json(rows.map((row) => ({
            sourceCurrency: row.source_currency,
            destinationCurrency: row.destination_currency,
            rate: String(row.rate),
            updatedAt: row.updated_at,
          })));
        } catch {
          return json({ error: "EXCHANGE_RATES_UNAVAILABLE" }, 503);
        }
      }

      // Existing Hyperdrive implementation remains the default rollback path.
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          `SELECT source_currency, destination_currency, rate::text, updated_at
             FROM public.bank_exchange_rates
            ORDER BY source_currency, destination_currency`,
        ));
        return json(result.rows.map((row) => ({
          sourceCurrency: row.source_currency,
          destinationCurrency: row.destination_currency,
          rate: String(row.rate),
          updatedAt: row.updated_at,
        })));
      } catch { return json({ error: "EXCHANGE_RATES_UNAVAILABLE" }, 503); }
    }

    // Saved payment methods expose only masked metadata. Encrypted account
    // numbers are never selected or returned by this read endpoint.
    if (url.pathname === "/api/bank/saved-payment-methods" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          `SELECT id, method, card_brand, bank_name, account_holder, country,
                  last_four, created_at
             FROM public.bank_saved_payment_methods
            WHERE user_id = $1 AND deleted_at IS NULL
            ORDER BY created_at DESC
            LIMIT 20`,
          [claims.sub],
        ));
        return json(result.rows.map((row) => ({
          id: row.id,
          method: row.method,
          ...(row.card_brand ? { cardBrand: row.card_brand } : {}),
          ...(row.bank_name ? { bankName: row.bank_name } : {}),
          ...(row.account_holder ? { accountHolder: row.account_holder } : {}),
          ...(row.country ? { country: row.country } : {}),
          lastFour: row.last_four,
          createdAt: new Date(row.created_at as string | Date).toISOString(),
        })));
      } catch {
        return json({ error: "SAVED_PAYMENT_METHODS_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/saved-payment-methods" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "INVALID_PAYMENT_METHOD_FIELDS" }, 400);

      const allowedFields = new Set([
        "method", "cardBrand", "lastFour", "bankName", "accountHolder", "bankAccountNumber", "country",
      ]);
      if (Object.keys(body).some((key) => !allowedFields.has(key))) {
        return json({ error: "INVALID_PAYMENT_METHOD_FIELDS" }, 400);
      }
      const method = typeof body.method === "string" ? body.method : "";
      if (method !== "bank_card" && method !== "bank_transfer") {
        return json({ error: "INVALID_PAYMENT_METHOD" }, 400);
      }

      let lastFour = "";
      let cardBrand: string | null = null;
      let bankName: string | null = null;
      let accountHolder: string | null = null;
      let country: string | null = null;
      let accountNumberEncrypted: string | null = null;

      if (method === "bank_card") {
        cardBrand = typeof body.cardBrand === "string" ? body.cardBrand.trim() : null;
        lastFour = typeof body.lastFour === "string" ? body.lastFour.trim() : "";
        if (!cardBrand || cardBrand.length > 40 || !/^[0-9]{4}$/.test(lastFour)) {
          return json({ error: "INVALID_CARD_DETAILS" }, 400);
        }
      } else {
        bankName = typeof body.bankName === "string" ? body.bankName.trim() : null;
        accountHolder = typeof body.accountHolder === "string" ? body.accountHolder.trim() : null;
        country = typeof body.country === "string" ? (body.country.trim().slice(0, 80) || null) : null;
        const accountNumber = typeof body.bankAccountNumber === "string" ? body.bankAccountNumber : "";
        if (!bankName || bankName.length > 120 || !accountHolder || accountHolder.length > 160 || !accountNumber.trim() || accountNumber.length > 96 ||
            (typeof body.country === "string" && body.country.trim().length > 80)) {
          return json({ error: "INVALID_BANK_ACCOUNT_DETAILS" }, 400);
        }
        let normalized: string;
        try { normalized = normalizeBankAccountNumber(accountNumber); }
        catch { return json({ error: "INVALID_BANK_ACCOUNT_NUMBER" }, 400); }
        lastFour = normalized.slice(-4);
        accountNumberEncrypted = null;
      }

      try {
        const saved = await withCustomerWrite(env, claims.sub, async (client) => {
          const profile = await client.query(
            `SELECT account_status, accepted_terms_at,
                    vault_subscription_status, vault_subscription_expires_at,
                    EXISTS (
                      SELECT 1 FROM public.bank_vault_admin_entitlements e
                       WHERE e.user_id = bank_users.id
                         AND (e.expires_at IS NULL OR e.expires_at > now())
                    ) AS admin_grant_active
               FROM public.bank_users
              WHERE id = $1
              LIMIT 1`,
            [claims.sub],
          );
          const user = profile.rows[0];
          if (!user) return { error: "BANK_ACCOUNT_NOT_FOUND" as const };
          if (user.account_status !== "active" || !user.accepted_terms_at) {
            return { error: "ACCOUNT_SETUP_REQUIRED" as const };
          }
          const subscriptionActive = user.vault_subscription_status === "active" &&
            Boolean(user.vault_subscription_expires_at) &&
            new Date(user.vault_subscription_expires_at).getTime() > Date.now();
          if (!user.admin_grant_active && !subscriptionActive) {
            return { error: "PRIVATE_VAULT_ACCESS_REQUIRED" as const };
          }

          if (method === "bank_transfer") {
            try { accountNumberEncrypted = await encryptBankAccountNumber(normalizeBankAccountNumber(String(body.bankAccountNumber)), env); }
            catch { return { error: "SECURE_BANK_ACCOUNT_STORAGE_UNAVAILABLE" as const }; }
          }

          await client.query(
            "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)",
            [`saved-payment-methods:${claims.sub}`],
          );
          const count = await client.query<{ total: number }>(
            "SELECT count(*)::int AS total FROM public.bank_saved_payment_methods WHERE user_id = $1 AND deleted_at IS NULL",
            [claims.sub],
          );
          if ((count.rows[0]?.total ?? 0) >= 10) return { error: "PAYMENT_METHOD_LIMIT_REACHED" as const };

          const inserted = await client.query(
            `INSERT INTO public.bank_saved_payment_methods
              (user_id, method, card_brand, bank_name, account_holder, account_number_encrypted, country, last_four)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             RETURNING id, method, card_brand, bank_name, account_holder, country, last_four, created_at`,
            [claims.sub, method, cardBrand, bankName, accountHolder, accountNumberEncrypted, country, lastFour],
          );
          const row = inserted.rows[0];
          if (!row) throw new Error("SAVED_PAYMENT_METHOD_INSERT_FAILED");

          await client.query(
            `INSERT INTO public.bank_audit_logs (actor_user_id, target_user_id, action, reason)
             VALUES ($1,$1,'save_payment_method',$2)`,
            [claims.sub, method === "bank_card"
              ? `Member saved a masked card reference ending ${lastFour}.`
              : `Member saved an encrypted bank-account reference ending ${lastFour}.`],
          );
          return { row };
        });
        if ("error" in saved) {
          const status = saved.error === "BANK_ACCOUNT_NOT_FOUND" ? 404
            : saved.error === "PRIVATE_VAULT_ACCESS_REQUIRED" ? 403
            : saved.error === "SECURE_BANK_ACCOUNT_STORAGE_UNAVAILABLE" ? 503
            : saved.error === "PAYMENT_METHOD_LIMIT_REACHED" || saved.error === "ACCOUNT_SETUP_REQUIRED" ? 409 : 400;
          return json({ error: saved.error }, status);
        }
        const row = saved.row;
        return json({
          id: row.id,
          method: row.method,
          ...(row.card_brand ? { cardBrand: row.card_brand } : {}),
          ...(row.bank_name ? { bankName: row.bank_name } : {}),
          ...(row.account_holder ? { accountHolder: row.account_holder } : {}),
          ...(row.country ? { country: row.country } : {}),
          lastFour: row.last_four,
          createdAt: new Date(row.created_at as string | Date).toISOString(),
        }, 201);
      } catch {
        return json({ error: "SAVED_PAYMENT_METHOD_CREATE_FAILED" }, 503);
      }
    }

    const savedPaymentMethodDeleteMatch = url.pathname.match(
      /^\/api\/bank\/saved-payment-methods\/([0-9a-f-]{36})$/i,
    );
    if (savedPaymentMethodDeleteMatch && request.method === "DELETE") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `UPDATE public.bank_saved_payment_methods
              SET deleted_at = now()
            WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
            RETURNING id`,
          [savedPaymentMethodDeleteMatch[1], claims.sub],
        ));
        if (!result.rows[0]) return json({ error: "SAVED_PAYMENT_METHOD_NOT_FOUND" }, 404);
        return json({ id: result.rows[0].id, deleted: true });
      } catch {
        return json({ error: "SAVED_PAYMENT_METHOD_DELETE_FAILED" }, 503);
      }
    }

    // Read-only customer wallet capabilities. Stored admin switches remain the
    // baseline; active account/wallet restrictions can only further disable them.
    // This is a status/read API, not a substitute for transactional guards in
    // future money-movement handlers (those routes currently fail closed).
    if (url.pathname === "/api/bank/wallet-controls" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          `SELECT w.id, w.currency, w.status,
                  (w.transfers_enabled AND w.status = 'active' AND NOT EXISTS (
                    SELECT 1 FROM public.bank_restrictions r
                     WHERE r.user_id = w.user_id AND r.status = 'active'
                       AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
                       AND (r.restriction_type IN ('suspend_user','read_only','restrict_outgoing_transfers')
                         OR (r.restriction_type = 'freeze_wallet' AND r.wallet_id = w.id))
                  )) AS transfers_enabled,
                  (w.deposits_enabled AND w.status = 'active' AND NOT EXISTS (
                    SELECT 1 FROM public.bank_restrictions r
                     WHERE r.user_id = w.user_id AND r.status = 'active'
                       AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
                       AND (r.restriction_type IN ('suspend_user','read_only','restrict_deposits')
                         OR (r.restriction_type = 'freeze_wallet' AND r.wallet_id = w.id))
                  )) AS deposits_enabled,
                  (w.withdrawals_enabled AND w.status = 'active' AND NOT EXISTS (
                    SELECT 1 FROM public.bank_restrictions r
                     WHERE r.user_id = w.user_id AND r.status = 'active'
                       AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
                       AND (r.restriction_type IN ('suspend_user','read_only','restrict_withdrawals')
                         OR (r.restriction_type = 'freeze_wallet' AND r.wallet_id = w.id))
                  )) AS withdrawals_enabled,
                  COALESCE(w.restriction_reason, (
                    SELECT r.reason FROM public.bank_restrictions r
                     WHERE r.user_id = w.user_id AND r.status = 'active'
                       AND r.effective_at <= now() AND (r.expires_at IS NULL OR r.expires_at > now())
                       AND (r.restriction_type IN ('suspend_user','read_only','restrict_outgoing_transfers',
                             'restrict_deposits','restrict_withdrawals')
                         OR (r.restriction_type = 'freeze_wallet' AND r.wallet_id = w.id))
                     ORDER BY r.effective_at DESC, r.created_at DESC LIMIT 1
                  )) AS restriction_reason,
                  w.restricted_at, w.updated_at
             FROM public.bank_wallets w
            WHERE user_id = $1
            ORDER BY w.currency ASC`,
          [claims.sub],
        ));
        return json(result.rows.map((row) => ({
          walletId: row.id,
          currency: row.currency,
          status: row.status,
          transfersEnabled: row.transfers_enabled === true,
          depositsEnabled: row.deposits_enabled === true,
          withdrawalsEnabled: row.withdrawals_enabled === true,
          restrictionReason: row.restriction_reason ?? null,
          restrictedAt: row.restricted_at ?? null,
          updatedAt: row.updated_at,
        })));
      } catch {
        return json({ error: "WALLET_CONTROLS_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/wallets" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        await ensureCustomerWallets(env, claims.sub);
        const wallets = await withCustomerRead(env, claims.sub, (client) => customerWallets(client, claims.sub!));
        return json(wallets);
      } catch {
        return json({ error: "BANK_WALLETS_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/transactions" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const rawLimit = Number(url.searchParams.get("limit") ?? 25);
      const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(rawLimit, 100)) : 25;
      try {
        const transactions = await withCustomerRead(env, claims.sub, (client) => customerTransactions(client, claims.sub!, url, limit));
        return json(transactions);
      } catch {
        return json({ error: "BANK_TRANSACTIONS_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/notification-preferences" &&
        (request.method === "GET" || request.method === "PATCH")) {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let updates: Record<string, unknown> = {};
      if (request.method === "PATCH") {
        try { updates = await request.json() as Record<string, unknown>; }
        catch { return json({ error: "INVALID_JSON" }, 400); }
        const allowed = ["emailAlertsEnabled", "transferAlertsEnabled", "walletAlertsEnabled"];
        if (!Object.keys(updates).length || Object.keys(updates).some((key) => !allowed.includes(key)) ||
            Object.values(updates).some((value) => typeof value !== "boolean")) {
          return json({ error: "INVALID_NOTIFICATION_PREFERENCES" }, 400);
        }
      }
      try {
        const preferences = await withCustomerWrite(env, claims.sub, async (client) => {
          if (request.method === "PATCH") {
            await client.query(
              `UPDATE public.bank_users SET
                vault_email_alerts_enabled = COALESCE($2, vault_email_alerts_enabled),
                push_transfer_alerts_enabled = COALESCE($3, push_transfer_alerts_enabled),
                push_wallet_alerts_enabled = COALESCE($4, push_wallet_alerts_enabled),
                push_security_alerts_enabled = true,
                updated_at = now()
               WHERE id = $1`,
              [claims.sub, updates.emailAlertsEnabled ?? null, updates.transferAlertsEnabled ?? null,
               updates.walletAlertsEnabled ?? null],
            );
          }
          const selected = await client.query(
            `SELECT vault_email_alerts_enabled, push_transfer_alerts_enabled,
                    push_wallet_alerts_enabled
               FROM public.bank_users WHERE id = $1 LIMIT 1`,
            [claims.sub],
          );
          const row = selected.rows[0];
          return row ? {
            emailAlertsEnabled: Boolean(row.vault_email_alerts_enabled),
            transferAlertsEnabled: Boolean(row.push_transfer_alerts_enabled),
            walletAlertsEnabled: Boolean(row.push_wallet_alerts_enabled),
            securityAlertsEnabled: true,
          } : null;
        });
        if (!preferences) return json({ error: "CUSTOMER_NOT_FOUND" }, 404);
        return json(preferences);
      } catch { return json({ error: "NOTIFICATION_PREFERENCES_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/notifications" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          `SELECT id, category, title, body, reference, read_at, created_at
             FROM public.bank_notifications WHERE user_id = $1
            ORDER BY created_at DESC LIMIT 50`,
          [claims.sub],
        ));
        return json(result.rows.map((row) => ({
          id: row.id, category: row.category, title: row.title, body: row.body,
          reference: row.reference, readAt: row.read_at, createdAt: row.created_at,
        })));
      } catch { return json({ error: "BANK_NOTIFICATIONS_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/notifications" && request.method === "DELETE") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          "DELETE FROM public.bank_notifications WHERE user_id = $1 RETURNING id",
          [claims.sub],
        ));
        return json({ deletedCount: result.rowCount ?? 0 });
      } catch { return json({ error: "BANK_NOTIFICATIONS_CLEAR_FAILED" }, 503); }
    }

    const notificationReadMatch = url.pathname.match(/^\/api\/bank\/notifications\/([0-9a-f-]{36})\/read$/i);
    if (notificationReadMatch && request.method === "PATCH") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `UPDATE public.bank_notifications SET read_at = now()
            WHERE id = $1 AND user_id = $2
            RETURNING id, category, title, body, reference, read_at, created_at`,
          [notificationReadMatch[1], claims.sub],
        ));
        const row = result.rows[0];
        if (!row) return json({ error: "NOTIFICATION_NOT_FOUND" }, 404);
        return json({
          id: row.id, category: row.category, title: row.title, body: row.body,
          reference: row.reference, readAt: row.read_at, createdAt: row.created_at,
        });
      } catch { return json({ error: "BANK_NOTIFICATION_READ_FAILED" }, 503); }
    }

    if (url.pathname === "/api/bank/support/conversations" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          `SELECT c.id, c.subject, c.category, c.transfer_reference, c.status,
                  c.customer_unread, c.last_message_at, c.created_at, c.updated_at,
                  (SELECT left(m.body, 160) FROM public.bank_support_messages m
                    WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message_preview
             FROM public.bank_support_conversations c
            WHERE c.user_id = $1 AND c.category = 'general'
            ORDER BY c.last_message_at DESC LIMIT 100`,
          [claims.sub],
        ));
        return json({ conversations: result.rows.map((row) => ({
          id: row.id, subject: row.subject, category: "general",
          transferReference: row.transfer_reference, status: row.status,
          customerUnread: row.customer_unread, lastMessagePreview: row.last_message_preview,
          lastMessageAt: row.last_message_at, createdAt: row.created_at, updatedAt: row.updated_at,
        })) });
      } catch { return json({ error: "SUPPORT_CONVERSATIONS_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/support/conversations" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const subject = typeof body.subject === "string" ? body.subject.trim() : "";
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (Object.keys(body).some((key) => !["subject","message","category"].includes(key)) ||
          !subject || subject.length > 120 || !message || message.length > 4000 ||
          (body.category !== undefined && body.category !== "general")) {
        return json({ error: "INVALID_SUPPORT_CONVERSATION" }, 400);
      }
      try {
        const created = await withCustomerWrite(env, claims.sub, async (client) => {
          const conversation = await client.query(
            `INSERT INTO public.bank_support_conversations
              (user_id, subject, category, status, customer_unread, admin_unread, last_message_at, updated_at)
             VALUES ($1,$2,'general','open',false,true,now(),now())
             RETURNING id, subject, status, customer_unread, last_message_at, created_at, updated_at`,
            [claims.sub, subject],
          );
          const row = conversation.rows[0];
          const messageResult = await client.query(
            `INSERT INTO public.bank_support_messages
              (conversation_id, sender_user_id, sender_role, body)
             VALUES ($1,$2,'customer',$3) RETURNING id, conversation_id, sender_role, body, created_at`,
            [row.id, claims.sub, message],
          );
          return { conversation: row, message: messageResult.rows[0] };
        });
        return json({ conversation: {
          id: created.conversation.id, subject: created.conversation.subject, status: created.conversation.status,
          customerUnread: created.conversation.customer_unread,
          lastMessagePreview: created.message.body.slice(0,160),
          lastMessageAt: created.conversation.last_message_at,
          createdAt: created.conversation.created_at, updatedAt: created.conversation.updated_at,
        } }, 201);
      } catch { return json({ error: "SUPPORT_CONVERSATION_CREATE_FAILED" }, 503); }
    }

    const supportMessagesMatch = url.pathname.match(/^\/api\/bank\/support\/conversations\/([0-9a-f-]{36})\/messages$/i);
    if (supportMessagesMatch && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          `SELECT m.id, m.conversation_id, m.sender_role, m.body, m.created_at
             FROM public.bank_support_messages m
             JOIN public.bank_support_conversations c ON c.id = m.conversation_id
            WHERE c.id = $1 AND c.user_id = $2 AND c.category = 'general'
            ORDER BY m.created_at ASC LIMIT 500`,
          [supportMessagesMatch[1], claims.sub],
        ));
        return json({ messages: result.rows.map((row) => ({
          id: row.id, conversationId: row.conversation_id, senderRole: row.sender_role,
          senderName: row.sender_role === "customer" ? "You" : "DUTSTAR support",
          body: row.body, createdAt: row.created_at,
        })) });
      } catch { return json({ error: "SUPPORT_MESSAGES_UNAVAILABLE" }, 503); }
    }

    if (supportMessagesMatch && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const message = typeof body.body === "string" ? body.body.trim() : "";
      if (Object.keys(body).length !== 1 || !message || message.length > 4000) {
        return json({ error: "INVALID_SUPPORT_MESSAGE" }, 400);
      }
      try {
        const created = await withCustomerWrite(env, claims.sub, async (client) => {
          const conversation = await client.query(
            `SELECT id FROM public.bank_support_conversations
              WHERE id = $1 AND user_id = $2 AND category = 'general'
              FOR UPDATE`,
            [supportMessagesMatch[1], claims.sub],
          );
          if (!conversation.rows[0]) return null;
          const result = await client.query(
            `INSERT INTO public.bank_support_messages
              (conversation_id, sender_user_id, sender_role, body)
             VALUES ($1,$2,'customer',$3)
             RETURNING id, conversation_id, sender_role, body, created_at`,
            [supportMessagesMatch[1], claims.sub, message],
          );
          await client.query(
            `UPDATE public.bank_support_conversations
                SET customer_unread = false, admin_unread = true,
                    last_message_at = now(), updated_at = now()
              WHERE id = $1 AND user_id = $2`,
            [supportMessagesMatch[1], claims.sub],
          );
          return result.rows[0];
        });
        if (!created) return json({ error: "SUPPORT_CONVERSATION_NOT_FOUND_OR_CLOSED" }, 404);
        return json({ message: {
          id: created.id, conversationId: created.conversation_id, senderRole: created.sender_role,
          senderName: "You", body: created.body, createdAt: created.created_at,
        } }, 201);
      } catch { return json({ error: "SUPPORT_MESSAGE_SEND_FAILED" }, 503); }
    }

    const supportReadMatch = url.pathname.match(/^\/api\/bank\/support\/conversations\/([0-9a-f-]{36})\/read$/i);
    if (supportReadMatch && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `UPDATE public.bank_support_conversations SET customer_unread = false, updated_at = now()
            WHERE id = $1 AND user_id = $2 AND category = 'general' RETURNING id`,
          [supportReadMatch[1], claims.sub],
        ));
        return result.rowCount ? json({ markedRead: true }) : json({ error: "SUPPORT_CONVERSATION_NOT_FOUND" }, 404);
      } catch { return json({ error: "SUPPORT_READ_UPDATE_FAILED" }, 503); }
    }

    // Finance report: customer-scoped posted ledger activity plus manually tracked finance summaries.
    if (url.pathname === "/api/bank/personal-finance/report" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const period = url.searchParams.get("period") ?? "month";
      if (!["month", "quarter", "year"].includes(period)) return json({ error: "INVALID_PERIOD" }, 400);
      const now = new Date();
      const startMonth = period === "year" ? 0 :
        period === "quarter" ? Math.floor(now.getUTCMonth() / 3) * 3 : now.getUTCMonth();
      const startDate = new Date(Date.UTC(now.getUTCFullYear(), startMonth, 1)).toISOString().slice(0, 10);
      const effectiveDate = "COALESCE(t.transaction_date, (t.created_at AT TIME ZONE 'UTC')::date)";
      const bucket = period === "month"
        ? "to_char(" + effectiveDate + ", 'YYYY-MM-DD')"
        : "to_char(" + effectiveDate + ", 'YYYY-MM')";
      try {
        const report = await withCustomerRead(env, claims.sub, async (client) => {
          const ledgerSummaries = await client.query(
            `SELECT w.id AS wallet_id, le.currency,
                    COALESCE(SUM(CASE WHEN le.side = 'credit' AND NOT (t.from_user_id = $1 AND t.to_user_id = $1) THEN le.amount_minor ELSE 0 END),0)::text AS inflow_minor,
                    COALESCE(SUM(CASE WHEN le.side = 'debit' AND NOT (t.from_user_id = $1 AND t.to_user_id = $1) THEN le.amount_minor ELSE 0 END),0)::text AS outflow_minor,
                    COALESCE(SUM(CASE WHEN NOT (t.from_user_id = $1 AND t.to_user_id = $1) AND le.side = 'credit' THEN le.amount_minor WHEN NOT (t.from_user_id = $1 AND t.to_user_id = $1) AND le.side = 'debit' THEN -le.amount_minor ELSE 0 END),0)::text AS net_minor
               FROM public.bank_ledger_entries le
               JOIN public.bank_transactions t ON t.id = le.transaction_id
               JOIN public.bank_wallets w ON w.id = le.wallet_id
              WHERE w.user_id = $1 AND t.status IN ('completed','reversed')
                AND le.side IN ('credit','debit') AND ${effectiveDate} >= $2
              GROUP BY w.id, le.currency ORDER BY le.currency, w.id`,
            [claims.sub, startDate],
          );
          const ledgerTrend = await client.query(
            `SELECT w.id AS wallet_id, ${bucket} AS period, le.currency,
                    COALESCE(SUM(CASE WHEN le.side = 'credit' AND NOT (t.from_user_id = $1 AND t.to_user_id = $1) THEN le.amount_minor ELSE 0 END),0)::text AS inflow_minor,
                    COALESCE(SUM(CASE WHEN le.side = 'debit' AND NOT (t.from_user_id = $1 AND t.to_user_id = $1) THEN le.amount_minor ELSE 0 END),0)::text AS outflow_minor
               FROM public.bank_ledger_entries le
               JOIN public.bank_transactions t ON t.id = le.transaction_id
               JOIN public.bank_wallets w ON w.id = le.wallet_id
              WHERE w.user_id = $1 AND t.status IN ('completed','reversed')
                AND le.side IN ('credit','debit') AND ${effectiveDate} >= $2
              GROUP BY w.id, period, le.currency ORDER BY period, le.currency, w.id`,
            [claims.sub, startDate],
          );
          const recentActivity = await client.query(
            `SELECT le.id, t.id AS transaction_id, w.id AS wallet_id,
                    COALESCE(t.reference, t.id::text) AS reference, t.type, t.status,
                    le.currency, le.side, t.from_user_id, t.to_user_id,
                    le.amount_minor::text AS amount_minor, COALESCE(t.description,'') AS description,
                    w.currency AS wallet_currency, ${effectiveDate}::text AS effective_date,
                    t.created_at
               FROM public.bank_ledger_entries le
               JOIN public.bank_transactions t ON t.id = le.transaction_id
               JOIN public.bank_wallets w ON w.id = le.wallet_id
              WHERE w.user_id = $1 AND t.status IN ('completed','reversed')
                AND le.side IN ('credit','debit')
              ORDER BY t.created_at DESC, le.created_at DESC LIMIT 20`,
            [claims.sub],
          );
          const accountSummaries = await client.query(
            `SELECT account_type AS type, currency, COUNT(*)::int AS account_count,
                    COALESCE(SUM(current_value_minor),0)::text AS current_value_minor,
                    COALESCE(SUM(target_amount_minor),0)::text AS target_amount_minor
               FROM public.bank_financial_accounts
              WHERE user_id = $1 AND status = 'active'
              GROUP BY account_type, currency ORDER BY account_type, currency`,
            [claims.sub],
          );
          const billSummaries = await client.query(
            `SELECT currency,
                    COUNT(*) FILTER (WHERE status = 'active')::int AS unpaid_count,
                    COALESCE(SUM(amount_minor) FILTER (WHERE status = 'active'),0)::text AS unpaid_amount_minor,
                    COUNT(*) FILTER (WHERE status = 'paid')::int AS recorded_paid_count,
                    COALESCE(SUM(amount_minor) FILTER (WHERE status = 'paid'),0)::text AS recorded_paid_amount_minor
               FROM public.bank_personal_finance_records
              WHERE user_id = $1 AND kind = 'bill' GROUP BY currency ORDER BY currency`,
            [claims.sub],
          );
          const loanSummaries = await client.query(
            `SELECT currency,
                    COUNT(*) FILTER (WHERE status = 'submitted')::int AS submitted_count,
                    COUNT(*) FILTER (WHERE status = 'withdrawn')::int AS withdrawn_count,
                    COALESCE(SUM(requested_amount_minor) FILTER (WHERE status = 'submitted'),0)::text AS requested_amount_minor
               FROM public.bank_finance_loan_applications
              WHERE user_id = $1 GROUP BY currency ORDER BY currency`,
            [claims.sub],
          );
          return { ledgerSummaries: ledgerSummaries.rows, ledgerTrend: ledgerTrend.rows,
            recentActivity: recentActivity.rows, accountSummaries: accountSummaries.rows,
            billSummaries: billSummaries.rows, loanSummaries: loanSummaries.rows };
        });
        return json({
          period,
          ledgerSummaries: report.ledgerSummaries.map((r) => ({ walletId:r.wallet_id, currency:r.currency,
            inflowMinor:String(r.inflow_minor), outflowMinor:String(r.outflow_minor), netMinor:String(r.net_minor) })),
          ledgerTrend: report.ledgerTrend.map((r) => ({ walletId:r.wallet_id, period:r.period, currency:r.currency,
            inflowMinor:String(r.inflow_minor), outflowMinor:String(r.outflow_minor) })),
          recentActivity: report.recentActivity.map((r) => ({
            id:r.id, transactionId:r.transaction_id, walletId:r.wallet_id, reference:r.reference,
            type:r.type, status:r.status, currency:r.currency,
            direction: r.from_user_id && r.from_user_id === r.to_user_id ? "transfer" : r.side === "credit" ? "inflow" : "outflow",
            amountMinor:String(r.amount_minor), description:r.description, walletCurrency:r.wallet_currency,
            effectiveDate:String(r.effective_date).slice(0,10), createdAt:r.created_at,
          })),
          accountSummaries: report.accountSummaries.map((r) => ({ type:r.type, currency:r.currency,
            accountCount:Number(r.account_count), currentValueMinor:String(r.current_value_minor), targetAmountMinor:String(r.target_amount_minor) })),
          billSummaries: report.billSummaries.map((r) => ({ currency:r.currency,
            unpaidCount:Number(r.unpaid_count), unpaidAmountMinor:String(r.unpaid_amount_minor),
            recordedPaidCount:Number(r.recorded_paid_count), recordedPaidAmountMinor:String(r.recorded_paid_amount_minor) })),
          loanSummaries: report.loanSummaries.map((r) => ({ currency:r.currency,
            submittedCount:Number(r.submitted_count), withdrawnCount:Number(r.withdrawn_count),
            requestedAmountMinor:String(r.requested_amount_minor) })),
        });
      } catch {
        return json({ error: "FINANCE_REPORT_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/personal-finance/loan-applications" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          `SELECT id, requested_amount_minor::text, currency, purpose, term_months,
                  status, submitted_at, created_at, updated_at
             FROM public.bank_finance_loan_applications
            WHERE user_id = $1 ORDER BY submitted_at DESC LIMIT 100`,
          [claims.sub],
        ));
        return json(result.rows.map((row) => ({
          id: row.id, requestedAmountMinor: row.requested_amount_minor,
          currency: row.currency, purpose: row.purpose, termMonths: row.term_months,
          status: row.status, submittedAt: row.submitted_at,
          createdAt: row.created_at, updatedAt: row.updated_at,
        })));
      } catch { return json({ error: "FINANCE_LOAN_APPLICATIONS_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/personal-finance/loan-applications" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const currencies = ["USD", "EUR", "GBP", "CAD"];
      const amount = typeof body.requestedAmountMinor === "string" ? body.requestedAmountMinor : "";
      const purpose = typeof body.purpose === "string" ? body.purpose.trim() : "";
      const termMonths = Number(body.termMonths);
      if (Object.keys(body).some((key) => !["requestedAmountMinor", "currency", "purpose", "termMonths"].includes(key)) ||
          !isValidMinorAmount(amount, false) ||
          !currencies.includes(String(body.currency)) || !purpose || purpose.length > 160 ||
          !Number.isInteger(termMonths) || termMonths < 1 || termMonths > 600) {
        return json({ error: "INVALID_FINANCE_LOAN_APPLICATION" }, 400);
      }
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `INSERT INTO public.bank_finance_loan_applications
             (user_id, requested_amount_minor, currency, purpose, term_months)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, requested_amount_minor::text, currency, purpose, term_months,
             status, submitted_at, created_at, updated_at`,
          [claims.sub, amount, body.currency, purpose, termMonths],
        ));
        const row = result.rows[0];
        if (!row) return json({ error: "FINANCE_LOAN_APPLICATION_SAVE_FAILED" }, 503);
        return json({
          id: row.id, requestedAmountMinor: row.requested_amount_minor,
          currency: row.currency, purpose: row.purpose, termMonths: row.term_months,
          status: row.status, submittedAt: row.submitted_at,
          createdAt: row.created_at, updatedAt: row.updated_at,
        }, 201);
      } catch { return json({ error: "FINANCE_LOAN_APPLICATION_SAVE_FAILED" }, 503); }
    }

    const loanApplicationMatch = url.pathname.match(/^\/api\/bank\/personal-finance\/loan-applications\/([0-9a-f-]{36})$/i);
    if (loanApplicationMatch && request.method === "PATCH") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (Object.keys(body).length !== 1 || body.status !== "withdrawn") {
        return json({ error: "INVALID_WITHDRAWAL_REQUEST" }, 400);
      }
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `UPDATE public.bank_finance_loan_applications
              SET status = 'withdrawn', updated_at = now()
            WHERE id = $1 AND user_id = $2 AND status = 'submitted'
            RETURNING id, requested_amount_minor::text, currency, purpose, term_months,
              status, submitted_at, created_at, updated_at`,
          [loanApplicationMatch[1], claims.sub],
        ));
        const row = result.rows[0];
        if (!row) return json({ error: "LOAN_APPLICATION_NOT_FOUND_OR_ALREADY_WITHDRAWN" }, 404);
        return json({
          id: row.id, requestedAmountMinor: row.requested_amount_minor,
          currency: row.currency, purpose: row.purpose, termMonths: row.term_months,
          status: row.status, submittedAt: row.submitted_at,
          createdAt: row.created_at, updatedAt: row.updated_at,
        });
      } catch { return json({ error: "FINANCE_LOAN_APPLICATION_WITHDRAW_FAILED" }, 503); }
    }

    // Finance overview mirrors the source store's period summaries, trend,
    // category breakdown and six most recent expenses. All reads are owner-scoped.
    if (url.pathname === "/api/bank/personal-finance/overview" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      const period = url.searchParams.get("period") ?? "month";
      if (!["month", "quarter", "year"].includes(period)) {
        return json({ error: "INVALID_PERIOD" }, 400);
      }
      const now = new Date();
      const year = now.getUTCFullYear();
      const month = now.getUTCMonth();
      const startMonth = period === "year" ? 0 :
        period === "quarter" ? Math.floor(month / 3) * 3 : month;
      const startDate = new Date(Date.UTC(year, startMonth, 1)).toISOString().slice(0, 10);
      const trendBucket = period === "month"
        ? "to_char(record_date, 'YYYY-MM-DD')"
        : "to_char(record_date, 'YYYY-MM')";
      try {
        const overview = await withCustomerRead(env, claims.sub, async (client) => {
          const currencySummaries = await client.query(
            `SELECT currency,
                    COALESCE(SUM(CASE WHEN kind = 'expense' AND record_date >= $2 THEN amount_minor ELSE 0 END), 0)::text AS expenses_minor,
                    COALESCE(SUM(CASE WHEN kind = 'savings' AND status = 'active' THEN amount_minor ELSE 0 END), 0)::text AS savings_balance_minor,
                    COALESCE(SUM(CASE WHEN kind = 'savings' AND status = 'active' THEN target_amount_minor ELSE 0 END), 0)::text AS savings_target_minor,
                    COALESCE(SUM(CASE WHEN kind = 'investment' AND status = 'active' THEN amount_minor ELSE 0 END), 0)::text AS investment_value_minor,
                    COALESCE(SUM(CASE WHEN kind = 'loan' AND status = 'active' THEN amount_minor ELSE 0 END), 0)::text AS loan_balance_minor,
                    COALESCE(SUM(CASE WHEN kind = 'bill' AND status = 'active' THEN amount_minor ELSE 0 END), 0)::text AS unpaid_bills_minor
               FROM public.bank_personal_finance_records
              WHERE user_id = $1
              GROUP BY currency
              ORDER BY currency`,
            [claims.sub, startDate],
          );
          const expenseTrend = await client.query(
            `SELECT ${trendBucket} AS period, currency,
                    COALESCE(SUM(amount_minor), 0)::text AS amount_minor
               FROM public.bank_personal_finance_records
              WHERE user_id = $1 AND kind = 'expense' AND record_date >= $2
              GROUP BY period, currency
              ORDER BY period, currency`,
            [claims.sub, startDate],
          );
          const expenseCategories = await client.query(
            `SELECT COALESCE(NULLIF(btrim(category), ''), 'Uncategorized') AS category,
                    currency, COALESCE(SUM(amount_minor), 0)::text AS amount_minor
               FROM public.bank_personal_finance_records
              WHERE user_id = $1 AND kind = 'expense' AND record_date >= $2
              GROUP BY COALESCE(NULLIF(btrim(category), ''), 'Uncategorized'), currency
              ORDER BY SUM(amount_minor) DESC`,
            [claims.sub, startDate],
          );
          const recentExpenses = await client.query(
            `SELECT id, kind, title, category, currency, amount_minor::text,
                    target_amount_minor::text, record_date, due_date, frequency,
                    status, notes, created_at, updated_at
               FROM public.bank_personal_finance_records
              WHERE user_id = $1 AND kind = 'expense'
              ORDER BY record_date DESC, created_at DESC
              LIMIT 6`,
            [claims.sub],
          );
          return { currencySummaries: currencySummaries.rows,
            expenseTrend: expenseTrend.rows, expenseCategories: expenseCategories.rows,
            recentExpenses: recentExpenses.rows };
        });
        return json({
          period,
          currencySummaries: overview.currencySummaries.map((row) => ({
            currency: row.currency,
            expensesMinor: String(row.expenses_minor),
            savingsBalanceMinor: String(row.savings_balance_minor),
            savingsTargetMinor: String(row.savings_target_minor),
            investmentValueMinor: String(row.investment_value_minor),
            loanBalanceMinor: String(row.loan_balance_minor),
            unpaidBillsMinor: String(row.unpaid_bills_minor),
          })),
          expenseTrend: overview.expenseTrend.map((row) => ({
            period: row.period, currency: row.currency, amountMinor: String(row.amount_minor),
          })),
          expenseCategories: overview.expenseCategories.map((row) => ({
            category: row.category, currency: row.currency, amountMinor: String(row.amount_minor),
          })),
          recentExpenses: overview.recentExpenses.map((row) => ({
            id: row.id, kind: row.kind, title: row.title, category: row.category,
            currency: row.currency, amountMinor: String(row.amount_minor),
            targetAmountMinor: row.target_amount_minor === null ? null : String(row.target_amount_minor),
            recordDate: row.record_date, dueDate: row.due_date, frequency: row.frequency,
            status: row.status, notes: row.notes, createdAt: row.created_at, updatedAt: row.updated_at,
          })),
        });
      } catch {
        return json({ error: "PERSONAL_FINANCE_OVERVIEW_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/personal-finance/accounts" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerRead(env, claims.sub, (client) => client.query(
          `SELECT id, account_type, name, currency, current_value_minor::text,
                  target_amount_minor::text, opened_on, status, notes, created_at, updated_at
             FROM public.bank_financial_accounts WHERE user_id = $1
            ORDER BY status, updated_at DESC LIMIT 100`,
          [claims.sub],
        ));
        return json(result.rows.map((row) => ({
          id: row.id, type: row.account_type, name: row.name, currency: row.currency,
          currentValueMinor: row.current_value_minor, targetAmountMinor: row.target_amount_minor,
          openedOn: row.opened_on, status: row.status, notes: row.notes,
          createdAt: row.created_at, updatedAt: row.updated_at,
        })));
      } catch { return json({ error: "FINANCIAL_ACCOUNTS_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/personal-finance/accounts" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const currencies = ["USD", "EUR", "GBP", "CAD"];
      const currentValue = typeof body.currentValueMinor === "string" ? body.currentValueMinor : "";
      const target = body.targetAmountMinor == null ? null : String(body.targetAmountMinor);
      const validDate = (value: unknown) => typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        Number.isFinite(new Date(value + "T00:00:00.000Z").getTime()) &&
        new Date(value + "T00:00:00.000Z").toISOString().slice(0, 10) === value;
      if (Object.keys(body).some((key) => !["type","name","currency","currentValueMinor","targetAmountMinor","openedOn","notes"].includes(key)) ||
          !["savings","investment"].includes(String(body.type)) ||
          typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 120 ||
          !currencies.includes(String(body.currency)) || !isValidMinorAmount(currentValue) ||
          (target !== null && !isValidMinorAmount(target, false)) ||
          (body.type === "investment" && target !== null) || !validDate(body.openedOn) ||
          (body.notes !== undefined && body.notes !== null && typeof body.notes !== "string")) {
        return json({ error: "INVALID_FINANCIAL_ACCOUNT" }, 400);
      }
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `INSERT INTO public.bank_financial_accounts
            (user_id, account_type, name, currency, current_value_minor, target_amount_minor, opened_on, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING id, account_type, name, currency, current_value_minor::text,
             target_amount_minor::text, opened_on, status, notes, created_at, updated_at`,
          [claims.sub, body.type, body.name.trim(), body.currency, currentValue, target,
           body.openedOn, typeof body.notes === "string" ? body.notes.trim().slice(0,2000) || null : null],
        ));
        const row = result.rows[0];
        if (!row) return json({ error: "FINANCIAL_ACCOUNT_SAVE_FAILED" }, 503);
        return json({
          id: row.id, type: row.account_type, name: row.name, currency: row.currency,
          currentValueMinor: row.current_value_minor, targetAmountMinor: row.target_amount_minor,
          openedOn: row.opened_on, status: row.status, notes: row.notes,
          createdAt: row.created_at, updatedAt: row.updated_at,
        }, 201);
      } catch { return json({ error: "FINANCIAL_ACCOUNT_SAVE_FAILED" }, 503); }
    }

    const financialAccountMatch = url.pathname.match(/^\/api\/bank\/personal-finance\/accounts\/([0-9a-f-]{36})$/i);
    if (financialAccountMatch && request.method === "PATCH") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const allowed = ["name","currentValueMinor","targetAmountMinor","status","notes"];
      if (!Object.keys(body).length || Object.keys(body).some((key) => !allowed.includes(key))) {
        return json({ error: "INVALID_FINANCIAL_ACCOUNT_UPDATE" }, 400);
      }
      const sets: string[] = [];
      const values: unknown[] = [financialAccountMatch[1], claims.sub];
      for (const [key, value] of Object.entries(body)) {
        if (key === "name") {
          if (typeof value !== "string" || !value.trim() || value.trim().length > 120) return json({ error: "INVALID_ACCOUNT_NAME" }, 400);
          values.push(value.trim()); sets.push(`name = ${values.length}`);
        } else if (key === "currentValueMinor" || key === "targetAmountMinor") {
          if (value === null && key === "targetAmountMinor") values.push(null);
          else {
            const amount = String(value);
            if (!isValidMinorAmount(amount, key === "currentValueMinor") || (key === "targetAmountMinor" && BigInt(amount) <= 0n)) return json({ error: "INVALID_ACCOUNT_AMOUNT" }, 400);
            values.push(amount);
          }
          sets.push(`${key === "currentValueMinor" ? "current_value_minor" : "target_amount_minor"} = ${values.length}`);
        } else if (key === "status") {
          if (!["active","closed"].includes(String(value))) return json({ error: "INVALID_ACCOUNT_STATUS" }, 400);
          values.push(value); sets.push(`status = ${values.length}`);
        } else if (key === "notes") {
          if (value !== null && typeof value !== "string") return json({ error: "INVALID_ACCOUNT_NOTES" }, 400);
          values.push(value === null ? null : value.trim().slice(0,2000) || null); sets.push(`notes = ${values.length}`);
        }
      }
      sets.push("updated_at = now()");
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `UPDATE public.bank_financial_accounts SET ${sets.join(", ")}
            WHERE id = $1 AND user_id = $2
            RETURNING id, account_type, name, currency, current_value_minor::text,
              target_amount_minor::text, opened_on, status, notes, created_at, updated_at`,
          values,
        ));
        const row = result.rows[0];
        if (!row) return json({ error: "FINANCIAL_ACCOUNT_NOT_FOUND" }, 404);
        return json({
          id: row.id, type: row.account_type, name: row.name, currency: row.currency,
          currentValueMinor: row.current_value_minor, targetAmountMinor: row.target_amount_minor,
          openedOn: row.opened_on, status: row.status, notes: row.notes,
          createdAt: row.created_at, updatedAt: row.updated_at,
        });
      } catch { return json({ error: "FINANCIAL_ACCOUNT_UPDATE_FAILED" }, 503); }
    }

    if (url.pathname === "/api/bank/personal-finance/records" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);

      const rawPage = Number(url.searchParams.get("page") ?? 1);
      const rawPageSize = Number(url.searchParams.get("pageSize") ?? 20);
      const page = Number.isInteger(rawPage) ? Math.max(1, Math.min(rawPage, 10_000)) : 1;
      const pageSize = Number.isInteger(rawPageSize) ? Math.max(1, Math.min(rawPageSize, 100)) : 20;
      const kind = url.searchParams.get("kind");
      const currency = url.searchParams.get("currency");
      const allowedKinds = ["expense", "savings", "investment", "loan", "bill"];
      const allowedCurrencies = ["USD", "EUR", "GBP", "CAD"];
      if (kind && !allowedKinds.includes(kind)) return json({ error: "INVALID_KIND" }, 400);
      if (currency && !allowedCurrencies.includes(currency)) return json({ error: "INVALID_CURRENCY" }, 400);

      try {
        const result = await withCustomerRead(env, claims.sub, async (client) => {
          const filters = ["user_id = $1"];
          const values: unknown[] = [claims.sub];
          if (kind) { values.push(kind); filters.push(`kind = ${values.length}`); }
          if (currency) { values.push(currency); filters.push(`currency = ${values.length}`); }
          const countResult = await client.query(
            `SELECT count(*)::int AS total FROM public.bank_personal_finance_records WHERE ${filters.join(" AND ")}`,
            values,
          );
          values.push(pageSize);
          const limitIndex = values.length;
          values.push((page - 1) * pageSize);
          const records = await client.query(
            `SELECT id, kind, title, category, currency, amount_minor::text,
                    target_amount_minor::text, record_date, due_date, frequency,
                    status, notes, created_at, updated_at
               FROM public.bank_personal_finance_records
              WHERE ${filters.join(" AND ")}
              ORDER BY record_date DESC, created_at DESC
              LIMIT ${limitIndex} OFFSET ${values.length}`,
            values,
          );
          return { records: records.rows, total: countResult.rows[0]?.total ?? 0 };
        });
        return json({
          records: result.records.map((row) => ({
            id: row.id, kind: row.kind, title: row.title, category: row.category,
            currency: row.currency, amountMinor: String(row.amount_minor),
            targetAmountMinor: row.target_amount_minor === null ? null : String(row.target_amount_minor),
            recordDate: row.record_date, dueDate: row.due_date, frequency: row.frequency,
            status: row.status, notes: row.notes, createdAt: row.created_at, updatedAt: row.updated_at,
          })),
          total: result.total, page, pageSize,
        });
      } catch {
        return json({ error: "PERSONAL_FINANCE_UNAVAILABLE" }, 503);
      }
    }

    if (url.pathname === "/api/bank/personal-finance/records" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const kinds = ["expense", "savings", "investment", "loan", "bill"];
      const currencies = ["USD", "EUR", "GBP", "CAD"];
      const frequencies = ["once", "weekly", "monthly", "quarterly", "yearly"];
      const amount = typeof body.amountMinor === "string" ? body.amountMinor : String(body.amountMinor ?? "");
      const target = body.targetAmountMinor == null ? null : String(body.targetAmountMinor);
      if (!kinds.includes(String(body.kind)) || !currencies.includes(String(body.currency)) ||
          typeof body.title !== "string" || !body.title.trim() || body.title.length > 160 ||
          !isValidMinorAmount(amount) ||
          (body.kind === "expense" && BigInt(amount) === 0n) ||
          typeof body.recordDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.recordDate) ||
          (body.dueDate != null && (typeof body.dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.dueDate))) ||
          (body.frequency != null && !frequencies.includes(String(body.frequency))) ||
          (body.kind === "savings" && (!target || !isValidMinorAmount(target, false))) ||
          (body.kind !== "savings" && target !== null)) {
        return json({ error: "INVALID_PERSONAL_FINANCE_RECORD" }, 400);
      }
      try {
        const result = await withCustomerWrite(env, claims.sub, async (client) => client.query(
          `INSERT INTO public.bank_personal_finance_records
            (user_id, kind, title, category, currency, amount_minor, target_amount_minor,
             record_date, due_date, frequency, status, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'active',$11)
           RETURNING id, kind, title, category, currency, amount_minor::text,
             target_amount_minor::text, record_date, due_date, frequency, status, notes, created_at, updated_at`,
          [claims.sub, body.kind, body.title.trim(), typeof body.category === "string" ? body.category.slice(0,100) : null,
           body.currency, amount, target, body.recordDate, body.dueDate ?? null, body.frequency ?? null,
           typeof body.notes === "string" ? body.notes.slice(0,2000) : null],
        ));
        const row = result.rows[0];
        if (!row) return json({ error: "PERSONAL_FINANCE_SAVE_FAILED" }, 503);
        return json({ record: {
          id: row.id, kind: row.kind, title: row.title, category: row.category, currency: row.currency,
          amountMinor: row.amount_minor, targetAmountMinor: row.target_amount_minor,
          recordDate: row.record_date, dueDate: row.due_date, frequency: row.frequency,
          status: row.status, notes: row.notes, createdAt: row.created_at, updatedAt: row.updated_at,
        } }, 201);
      } catch { return json({ error: "PERSONAL_FINANCE_SAVE_FAILED" }, 503); }
    }

    const personalFinanceRecordMatch = url.pathname.match(/^\/api\/bank\/personal-finance\/records\/([0-9a-f-]{36})$/i);
    if (personalFinanceRecordMatch && request.method === "DELETE") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          "DELETE FROM public.bank_personal_finance_records WHERE id = $1 AND user_id = $2 RETURNING id",
          [personalFinanceRecordMatch[1], claims.sub],
        ));
        return result.rowCount ? json({ deleted: true }) : json({ error: "RECORD_NOT_FOUND" }, 404);
      } catch { return json({ error: "PERSONAL_FINANCE_DELETE_FAILED" }, 503); }
    }

    if (personalFinanceRecordMatch && request.method === "PATCH") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const allowed: Record<string, string> = {
        title: "title", category: "category", amountMinor: "amount_minor",
        targetAmountMinor: "target_amount_minor", recordDate: "record_date",
        dueDate: "due_date", frequency: "frequency", status: "status", notes: "notes",
      };
      const entries = Object.entries(body).filter(([key]) => Object.hasOwn(allowed, key));
      if (!entries.length || entries.length !== Object.keys(body).length) return json({ error: "INVALID_UPDATE_FIELDS" }, 400);
      const sets: string[] = [];
      const values: unknown[] = [personalFinanceRecordMatch[1], claims.sub];
      for (const [key, value] of entries) {
        if (key === "amountMinor" || key === "targetAmountMinor") {
          if (key === "targetAmountMinor" && value === null) {
            values.push(null);
          } else {
            const amount = String(value);
            if (!isValidMinorAmount(amount, key === "amountMinor") ||
                (key === "targetAmountMinor" && BigInt(amount) <= 0n)) {
              return json({ error: "INVALID_AMOUNT" }, 400);
            }
            values.push(amount);
          }
        } else if (key === "status") {
          if (!["active", "paid", "closed"].includes(String(value))) return json({ error: "INVALID_STATUS" }, 400);
          values.push(value);
        } else if (key === "frequency") {
          if (value !== null && !["once", "weekly", "monthly", "quarterly", "yearly"].includes(String(value))) return json({ error: "INVALID_FREQUENCY" }, 400);
          values.push(value);
        } else if (key === "recordDate" || key === "dueDate") {
          if (value !== null && (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))) return json({ error: "INVALID_DATE" }, 400);
          values.push(value);
        } else if (key === "title") {
          if (typeof value !== "string" || !value.trim() || value.length > 160) return json({ error: "INVALID_TITLE" }, 400);
          values.push(value.trim());
        } else if (key === "category" || key === "notes") {
          if (value !== null && typeof value !== "string") return json({ error: "INVALID_TEXT_FIELD" }, 400);
          values.push(value === null ? null : String(value).slice(0, key === "notes" ? 2000 : 100));
        }
        sets.push(`${allowed[key]} = ${values.length}`);
      }
      sets.push("updated_at = now()");
      try {
        const result = await withCustomerWrite(env, claims.sub, (client) => client.query(
          `UPDATE public.bank_personal_finance_records SET ${sets.join(", ")}
            WHERE id = $1 AND user_id = $2
            RETURNING id, kind, title, category, currency, amount_minor::text,
              target_amount_minor::text, record_date, due_date, frequency, status, notes, created_at, updated_at`,
          values,
        ));
        const row = result.rows[0];
        if (!row) return json({ error: "RECORD_NOT_FOUND" }, 404);
        return json({ record: {
          id: row.id, kind: row.kind, title: row.title, category: row.category, currency: row.currency,
          amountMinor: row.amount_minor, targetAmountMinor: row.target_amount_minor,
          recordDate: row.record_date, dueDate: row.due_date, frequency: row.frequency,
          status: row.status, notes: row.notes, createdAt: row.created_at, updatedAt: row.updated_at,
        } });
      } catch { return json({ error: "PERSONAL_FINANCE_UPDATE_FAILED" }, 503); }
    }


    if (url.pathname === "/api/bank/vault/paystack/manage-renewal" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      if (!env.PAYSTACK_SECRET_KEY) return json({ error: "PAYSTACK_NOT_CONFIGURED" }, 503);
      const token = vaultSessionCredential(request);
      if (!token) return json({ error: "VAULT_SESSION_REQUIRED" }, 423);
      try {
        const tokenHash = await vaultSessionTokenHash(token);
        const account = await withCustomerRead(env, claims.sub, async (client) => {
          const session = await client.query(
            `SELECT 1 FROM public.bank_vault_sessions
              WHERE user_id=$1 AND token_hash=$2 AND expires_at > now() LIMIT 1`,
            [claims.sub,tokenHash],
          );
          if (!session.rowCount) return { sessionInvalid: true as const };
          const result = await client.query(
            `SELECT vault_subscription_payment_status,vault_subscription_auto_renew,
                    vault_paystack_subscription_code
               FROM public.bank_users WHERE id=$1 LIMIT 1`,
            [claims.sub],
          );
          return result.rows[0] ?? null;
        });
        if (account && "sessionInvalid" in account) return json({ error: "VAULT_SESSION_INVALID_OR_EXPIRED" }, 423);
        if (!account) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        const subscriptionCode = String(account.vault_paystack_subscription_code ?? "");
        if (account.vault_subscription_payment_status !== "success" ||
            account.vault_subscription_auto_renew !== true ||
            !/^[A-Za-z0-9_-]{8,100}$/.test(subscriptionCode)) {
          return json({ error: "PAYSTACK_RENEWAL_NOT_LINKED" }, 409);
        }
        const response = await fetch(
          `https://api.paystack.co/subscription/${encodeURIComponent(subscriptionCode)}/manage/email`,
          { method: "POST", headers: {
              authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
              accept: "application/json",
              "content-type": "application/json",
            } },
        );
        const payload = await response.json() as { status?: boolean };
        if (!response.ok || payload.status !== true) return json({ error: "PAYSTACK_MANAGEMENT_EMAIL_FAILED" }, 502);
        await withCustomerWrite(env, claims.sub, (client) => client.query(
          `INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
           VALUES ($1,$1,'email_private_vault_renewal_management_link',
             'Customer requested a Paystack subscription management email.')`,
          [claims.sub],
        ));
        return json({ sent: true });
      } catch { return json({ error: "PAYSTACK_RENEWAL_MANAGEMENT_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/vault/billing" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      // Plan prices and this customer's entitlement summary are not Vault-private
      // records. They must remain available before purchase, when no Vault session
      // can yet exist. All private Vault data routes still require a Vault session.
      try {
        const billing = await withCustomerRead(env, claims.sub, async (client) => {
          const user = await client.query(
            `SELECT vault_subscription_status, vault_subscription_expires_at
               FROM public.bank_users WHERE id = $1 LIMIT 1`,
            [claims.sub],
          );
          if (!user.rows[0]) return { missing: true as const };
          const grant = await client.query(
            `SELECT 1 FROM public.bank_vault_admin_entitlements
              WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > now()) LIMIT 1`,
            [claims.sub],
          );
          const planRows = await client.query(
            `SELECT plan_code, amount_minor, duration_days
               FROM public.bank_vault_paystack_plans
              WHERE plan_code IN ('1m','3m','1y')
              ORDER BY CASE plan_code WHEN '1m' THEN 1 WHEN '3m' THEN 2 WHEN '1y' THEN 3 ELSE 4 END`,
          );
          const subscriptionActive = user.rows[0].vault_subscription_status === "active" &&
            Boolean(user.rows[0].vault_subscription_expires_at) &&
            new Date(user.rows[0].vault_subscription_expires_at).getTime() > Date.now();
          const adminGrantActive = Boolean(grant.rowCount);
          return {
            adminGrantActive,
            accessActive: adminGrantActive || subscriptionActive,
            accessSource: adminGrantActive ? "admin_grant" : subscriptionActive ? "paystack_subscription" : "none",
            plans: planRows.rows.map((plan) => ({
              code: String(plan.plan_code),
              label: plan.plan_code === "1m" ? "1 month" : plan.plan_code === "3m" ? "3 months" : "1 year",
              durationMonths: plan.plan_code === "1m" ? 1 : plan.plan_code === "3m" ? 3 : 12,
              priceMinor: String(plan.amount_minor),
              currency: "NGN",
            })),
          };
        });
        if ("missing" in billing) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        return json({
          configured: Boolean(env.PAYSTACK_SECRET_KEY) && billing.plans.length > 0,
          provider: env.PAYSTACK_SECRET_KEY ? "paystack" : "unavailable",
          adminGrantActive: billing.adminGrantActive,
          accessActive: billing.accessActive,
          accessSource: billing.accessSource,
          recurringEnabled: false,
          plans: billing.plans,
        });
      } catch {
        return json({ error: "VAULT_BILLING_UNAVAILABLE" }, 503);
      }
    }

    // Paystack subscription checkout: the browser never supplies an amount.
    if ((url.pathname === "/api/bank/vault/paystack/initialize" || url.pathname === "/api/bank/vault/subscription/initialize") && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      if (!env.PAYSTACK_SECRET_KEY) return json({ error: "PAYSTACK_NOT_CONFIGURED" }, 503);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (Object.keys(body).some((key) => !["planCode","autoRenew"].includes(key)) ||
          (body.autoRenew !== undefined && typeof body.autoRenew !== "boolean")) {
        return json({ error: "INVALID_SUBSCRIPTION_OPTIONS" }, 400);
      }
      if (body.autoRenew === true) return json({ error: "VAULT_RECURRING_NOT_AVAILABLE" }, 409);
      const planCode = typeof body.planCode === "string" ? body.planCode.trim() : "";
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(planCode)) return json({ error: "INVALID_PLAN" }, 400);
      try {
        const result = await withCustomerWrite(env, claims.sub, async (client) => {
          const user = await client.query(
            "SELECT email FROM public.bank_users WHERE id = $1 FOR UPDATE", [claims.sub],
          );
          if (!user.rows[0]?.email) return { missing: true as const };
          const plan = await client.query(
            "SELECT plan_code, amount_minor, provider_plan_code, duration_days FROM public.bank_vault_paystack_plans WHERE plan_code = $1 LIMIT 1",
            [planCode],
          );
          const selected = plan.rows[0];
          if (!selected || !/^\d{1,12}$/.test(String(selected.amount_minor)) ||
              !Number.isInteger(Number(selected.duration_days)) || Number(selected.duration_days) < 1 ||
              Number(selected.duration_days) > 366) return { planMissing: true as const };
          const reference = "DUTSTAR_VAULT_" + crypto.randomUUID().replace(/-/g, "");
          const response = await fetch("https://api.paystack.co/transaction/initialize", {
            method: "POST",
            headers: { authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`, "content-type": "application/json" },
            body: JSON.stringify({
              email: user.rows[0].email,
              amount: String(selected.amount_minor),
              currency: "NGN",
              reference,
              ...(selected.provider_plan_code ? { plan: selected.provider_plan_code } : {}),
              metadata: { clerkUserId: claims.sub, planCode: selected.plan_code, product: "dutstar_vault" },
            }),
          });
          const payload = await response.json() as { status?: boolean; message?: string; data?: { authorization_url?: string; reference?: string } };
          if (!response.ok || !payload.status || !payload.data?.authorization_url || payload.data.reference !== reference) {
            return { providerError: true as const };
          }
          await client.query(
            `UPDATE public.bank_users SET vault_subscription_status = 'pending',
               vault_subscription_requested_at = now(), vault_subscription_plan = $2,
               vault_subscription_amount_minor = $3, vault_subscription_payment_reference = $4,
               vault_subscription_payment_status = 'pending', vault_subscription_payment_initialized_at = now(),
               vault_paystack_plan_code = $2, updated_at = now()
             WHERE id = $1`,
            [claims.sub, selected.plan_code, String(selected.amount_minor), reference],
          );
          return { authorizationUrl: payload.data.authorization_url, reference };
        });
        if ("missing" in result) return json({ error: "BANK_ACCOUNT_NOT_FOUND" }, 404);
        if ("planMissing" in result) return json({ error: "SUBSCRIPTION_PLAN_UNAVAILABLE" }, 404);
        if ("providerError" in result) return json({ error: "PAYSTACK_INITIALIZATION_FAILED" }, 502);
        return json(result, 201);
      } catch { return json({ error: "SUBSCRIPTION_INITIALIZATION_UNAVAILABLE" }, 503); }
    }

    async function verifyAndActivatePaystack(reference: string, userId: string, eventKey: string, eventType: string) {
      if (!env.PAYSTACK_SECRET_KEY) return { configured: false as const };
      const verifiedResponse = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
        headers: { authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`, accept: "application/json" },
      });
      const verified = await verifiedResponse.json() as {
        status?: boolean; data?: { status?: string; reference?: string; amount?: number; currency?: string; customer?: { email?: string }; metadata?: { clerkUserId?: string } };
      };
      if (!verifiedResponse.ok || !verified.status || verified.data?.status !== "success" ||
          verified.data.reference !== reference || verified.data.metadata?.clerkUserId !== userId ||
          verified.data.currency !== "NGN" || !Number.isSafeInteger(verified.data.amount)) {
        return { verified: false as const };
      }
      return withCustomerWrite(env, userId, async (client) => {
        const user = await client.query(
          `SELECT email, vault_subscription_amount_minor, vault_subscription_plan
             FROM public.bank_users WHERE id = $1 AND vault_subscription_payment_reference = $2 FOR UPDATE`,
          [userId, reference],
        );
        const row = user.rows[0];
        if (!row || String(row.vault_subscription_amount_minor) !== String(verified.data!.amount) ||
            (verified.data!.customer?.email && verified.data!.customer.email.toLowerCase() !== String(row.email).toLowerCase())) {
          return { verified: false as const };
        }
        const plan = await client.query(
          "SELECT duration_days FROM public.bank_vault_paystack_plans WHERE plan_code = $1 LIMIT 1",
          [row.vault_subscription_plan],
        );
        const days = Number(plan.rows[0]?.duration_days);
        if (!Number.isInteger(days) || days < 1 || days > 366) return { planInvalid: true as const };
        const event = await client.query(
          `INSERT INTO public.bank_vault_paystack_events (event_key, event_type, payment_reference, user_id)
           VALUES ($1,$2,$3,$4) ON CONFLICT (event_key) DO NOTHING RETURNING id`,
          [eventKey, eventType, reference, userId],
        );
        if (event.rowCount) {
          await client.query(
            `UPDATE public.bank_users SET vault_subscription_status = 'active',
               vault_subscription_expires_at = GREATEST(COALESCE(vault_subscription_expires_at, now()), now()) + ($2::text || ' days')::interval,
               vault_subscription_payment_status = 'success', vault_subscription_payment_verified_at = now(),
               updated_at = now() WHERE id = $1`,
            [userId, days],
          );
        }
        return { verified: true as const, alreadyProcessed: !event.rowCount };
      });
    }

    if ((url.pathname === "/api/bank/vault/paystack/verify" || url.pathname === "/api/bank/vault/subscription/verify") && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const reference = typeof body.reference === "string" ? body.reference.trim() : "";
      if (!/^[A-Za-z0-9_-]{8,100}$/.test(reference)) return json({ error: "INVALID_REFERENCE" }, 400);
      try {
        const result = await verifyAndActivatePaystack(reference, claims.sub, `payment:${reference}`, "transaction.verify");
        if ("configured" in result) return json({ error: "PAYSTACK_NOT_CONFIGURED" }, 503);
        if ("planInvalid" in result) return json({ error: "SUBSCRIPTION_PLAN_INVALID" }, 409);
        if (!result.verified) return json({ error: "PAYMENT_NOT_VERIFIED" }, 402);
        return json({ active: true, alreadyProcessed: result.alreadyProcessed });
      } catch { return json({ error: "PAYMENT_VERIFICATION_UNAVAILABLE" }, 503); }
    }

    if (url.pathname === "/api/bank/vault/paystack/webhook" && request.method === "POST") {
      const secret = env.PAYSTACK_WEBHOOK_SECRET || env.PAYSTACK_SECRET_KEY;
      if (!secret) return json({ error: "PAYSTACK_WEBHOOK_NOT_CONFIGURED" }, 503);
      const signature = request.headers.get("x-paystack-signature") || "";
      const raw = await request.text();
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
      const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw));
      const expected = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
      if (!/^[a-f0-9]{128}$/i.test(signature) || expected.toLowerCase() !== signature.toLowerCase()) {
        return json({ error: "INVALID_WEBHOOK_SIGNATURE" }, 401);
      }
      let event: { event?: string; data?: { reference?: string; id?: number; metadata?: { clerkUserId?: string } } };
      try { event = JSON.parse(raw) as typeof event; }
      catch { return json({ error: "INVALID_WEBHOOK_JSON" }, 400); }
      if (event.event !== "charge.success" || !event.data?.reference || !event.data.metadata?.clerkUserId) {
        return json({ received: true, ignored: true });
      }
      const userId = event.data.metadata.clerkUserId;
      if (typeof userId !== "string" || userId.length > 255) return json({ error: "INVALID_EVENT_METADATA" }, 400);
      try {
        const eventKey = `payment:${event.data.reference}`;
        const result = await verifyAndActivatePaystack(event.data.reference, userId, eventKey, event.event);
        if ("configured" in result) return json({ error: "PAYSTACK_NOT_CONFIGURED" }, 503);
        if (!result.verified) return json({ error: "PAYMENT_NOT_VERIFIED" }, 422);
        return json({ received: true, alreadyProcessed: result.alreadyProcessed });
      } catch { return json({ error: "WEBHOOK_PROCESSING_FAILED" }, 503); }
    }


    // Legacy member-to-member transfers and external settlement endpoints stay
    // explicitly disabled. They must never fall through as generic 503 routes
    // or imply that DUTSTAR can move funds through external banking rails.
    if (url.pathname === "/api/bank/transfers" && request.method === "POST") {
      return json({ error: "MEMBER_TRANSFERS_RETIRED", message: "Member-to-member transfers are no longer available." }, 410);
    }
    if ((url.pathname === "/api/bank/external-transfers" ||
         url.pathname === "/api/bank/incoming-external-transfers") && request.method === "POST") {
      return json({ error: "EXTERNAL_SETTLEMENT_DISABLED", message: "External transfers and payouts are not enabled. Use the internal ledger request workflow." }, 410);
    }

    // Deposit and withdrawal requests are internal-ledger requests only.
    // Deposits await administrator approval; withdrawals reserve available
    // balance pending administrator review. No provider payout is initiated.
    if (url.pathname === "/api/bank/ledger-requests" && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }

      const allowed = ["type","currency","amount","transactionPin","idempotencyKey","description","savedPaymentMethodId","paymentMethod"];
      if (Object.keys(body).some((key) => !allowed.includes(key))) return json({ error: "INVALID_REQUEST_FIELDS" }, 400);
      const type = body.type;
      const currency = body.currency;
      const amount = typeof body.amount === "string" ? body.amount.trim() : "";
      const pin = body.transactionPin;
      const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
      const description = typeof body.description === "string" ? body.description.trim() : null;
      const savedPaymentMethodId = body.savedPaymentMethodId;
      const paymentMethod = body.paymentMethod;
      if (type !== "deposit" && type !== "withdrawal") return json({ error: "INVALID_REQUEST_TYPE" }, 400);
      if (!["USD","EUR","GBP","NGN","CAD","AUD"].includes(String(currency))) return json({ error: "INVALID_CURRENCY" }, 400);
      if (!/^(?:0|[1-9][0-9]{0,15})(?:\\.[0-9]{1,2})?$/.test(amount)) return json({ error: "INVALID_AMOUNT" }, 400);
      const amountParts = amount.split(".");
      if (amountParts[0].length > (type === "deposit" ? 16 : 12)) return json({ error: "INVALID_AMOUNT" }, 400);
      const amountMinor = (BigInt(amountParts[0]) * 100n + BigInt((amountParts[1] || "").padEnd(2,"0") || "0")).toString();
      if (BigInt(amountMinor) <= 0n || BigInt(amountMinor) > MAX_SUPPORTED_MINOR_AMOUNT) return json({ error: "INVALID_AMOUNT" }, 400);
      if (typeof pin !== "string" || !/^[0-9]{6}$/.test(pin)) return json({ error: "INVALID_TRANSACTION_PIN" }, 400);
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) return json({ error: "INVALID_IDEMPOTENCY_KEY" }, 400);
      if (description !== null && description.length > 240) return json({ error: "INVALID_DESCRIPTION" }, 400);
      if (type === "deposit" && (savedPaymentMethodId !== undefined || paymentMethod !== undefined)) {
        return json({ error: "DEPOSITS_DO_NOT_ACCEPT_PAYMENT_DESTINATIONS" }, 400);
      }
      if (type === "withdrawal" &&
          (typeof savedPaymentMethodId !== "string" ||
           !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(savedPaymentMethodId) ||
           !["bank_card","bank_account"].includes(String(paymentMethod)))) {
        return json({ error: "SAVED_WITHDRAWAL_DESTINATION_REQUIRED" }, 400);
      }
      try {
        const result = await withCustomerWrite(env, claims.sub, async (client) => {
          const selected = await client.query(
            `SELECT transaction_pin_hash, transaction_pin_failed_attempts, transaction_pin_locked_until
               FROM public.bank_users WHERE id = $1 FOR UPDATE`,
            [claims.sub],
          );
          const user = selected.rows[0];
          if (!user) return { error: "BANK_ACCOUNT_NOT_FOUND", status: 404 };
          if (!user.transaction_pin_hash) return { error: "TRANSACTION_PIN_NOT_CONFIGURED", status: 409 };
          if (user.transaction_pin_locked_until && new Date(user.transaction_pin_locked_until).getTime() > Date.now()) {
            return { error: "PIN_LOCKED", status: 429 };
          }
          const validPin = await matchesTransactionPin(pin, String(user.transaction_pin_hash));
          if (!validPin) {
            const attempts = Number(user.transaction_pin_failed_attempts ?? 0) + 1;
            const locked = attempts >= TRANSACTION_PIN_MAX_FAILURES;
            await client.query(
              `UPDATE public.bank_users SET transaction_pin_failed_attempts=$2,
                transaction_pin_locked_until=$3, updated_at=now() WHERE id=$1`,
              [claims.sub, locked ? 0 : attempts, locked ? new Date(Date.now() + TRANSACTION_PIN_LOCK_MS) : null],
            );
            return { error: locked ? "PIN_LOCKED" : "TRANSACTION_PIN_INCORRECT", status: locked ? 429 : 403 };
          }
          await client.query(
            `UPDATE public.bank_users SET transaction_pin_failed_attempts=0,
              transaction_pin_locked_until=NULL, updated_at=now() WHERE id=$1`,
            [claims.sub],
          );
          const created = await client.query(
            `SELECT private.dutstar_customer_ledger_request_v1(
               $1,$2,$3::bigint,$4,$5,$6::uuid,$7
             ) AS payload`,
            [type, currency, amountMinor, idempotencyKey, description,
             type === "withdrawal" ? savedPaymentMethodId : null,
             type === "withdrawal" ? paymentMethod : null],
          );
          return { payload: created.rows[0]?.payload };
        });
        if ("error" in result) return json({ error: result.error }, result.status);
        if (!result.payload) return json({ error: "LEDGER_REQUEST_UNAVAILABLE" }, 503);
        const payload = result.payload as Record<string, unknown>;
        const amountValue = String(payload.amountMinor ?? amountMinor);
        const formatted = moneyMinor(amountValue);
        const requestStatus = String(payload.status ?? "pending_review");
        const message = requestStatus === "approved" && type === "deposit"
          ? "Your deposit request was approved and credited to your internal DUTSTAR ledger."
          : requestStatus === "approved"
            ? "Your withdrawal request was approved and recorded as an internal-ledger debit. No external payout was made."
            : requestStatus === "rejected"
              ? `Your ${type} request was declined.`
              : type === "deposit"
                ? "Your deposit request is waiting for administrator approval. No funds have been credited yet."
                : "Your available ledger balance is reserved while an administrator reviews this withdrawal request. No external payout has been initiated.";
        return json({
          id: payload.id,
          reference: payload.reference,
          type: payload.type,
          currency: payload.currency,
          amount: formatted,
          status: requestStatus,
          message,
          createdAt: payload.createdAt,
          mode: "internal_ledger",
        }, 201);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code) : "";
        if (code === "23505") return json({ error: "IDEMPOTENCY_REFERENCE_IN_USE" }, 409);
        if (code === "42501") return json({ error: "ACCOUNT_OR_OPERATION_RESTRICTED" }, 403);
        if (code === "P0002") return json({ error: "ACCOUNT_WALLET_OR_DESTINATION_NOT_FOUND" }, 404);
        if (code === "22023") return json({ error: "INVALID_OR_INSUFFICIENT_REQUEST" }, 400);
        return json({ error: "LEDGER_REQUEST_UNAVAILABLE" }, 503);
      }
    }


    // Customer-record Private Vault subscription removal. This is separate from
    // admin-granted entitlements: only an inactive decision is accepted, recurring
    // Paystack renewals must be cancelled by the member first, and payment records
    // are never approved/rejected or rewritten by this operation.
    const vaultSubscriptionAdminMatch = url.pathname.match(/^\/api\/bank\/admin\/users\/([^/]+)\/vault-subscription$/);
    if (vaultSubscriptionAdminMatch && request.method === "PATCH") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let auth;
      try { auth = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_UNAVAILABLE" }, 503); }
      if (!auth || !adminHasPermission(auth, "admin:customers:write")) {
        return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      }
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      if (Object.keys(body).some((key) => key !== "status") || body.status !== "inactive") {
        return json({
          error: "MANUAL_VAULT_SUBSCRIPTION_DECISIONS_DISABLED",
          message: "Administrators cannot manually approve or reject Vault subscriptions. Only confirmed Paystack payments activate access.",
        }, 409);
      }
      const targetUserId = decodeURIComponent(vaultSubscriptionAdminMatch[1]);
      if (!targetUserId || targetUserId.length > 255 || targetUserId.includes("/")) {
        return json({ error: "INVALID_CUSTOMER_ID" }, 400);
      }
      if (!env.DB) return json({ error: "DATABASE_UNAVAILABLE" }, 503);
      const db = new Client({
        connectionString: env.DB.connectionString,
        connectionTimeoutMillis: 5000,
        query_timeout: 12000,
      });
      let tx = false;
      try {
        await db.connect();
        await db.query("BEGIN");
        tx = true;
        await db.query("SET LOCAL ROLE dutstar_admin_write");
        const actor = await db.query(
          "SELECT id FROM public.bank_users WHERE id = $1 LIMIT 1",
          [claims.sub],
        );
        if (!actor.rows[0]) {
          await db.query("ROLLBACK"); tx = false;
          return json({ error: "ADMIN_BANK_PROFILE_NOT_FOUND" }, 409);
        }
        const target = await db.query(
          `SELECT id, vault_subscription_auto_renew
             FROM public.bank_users WHERE id = $1 FOR UPDATE`,
          [targetUserId],
        );
        if (!target.rows[0]) {
          await db.query("ROLLBACK"); tx = false;
          return json({ error: "CUSTOMER_NOT_FOUND" }, 404);
        }
        if (target.rows[0].vault_subscription_auto_renew === true) {
          await db.query("ROLLBACK"); tx = false;
          return json({
            error: "PAYSTACK_RENEWAL_ACTIVE",
            message: "The member must cancel Paystack renewal before an administrator can remove Vault access.",
          }, 409);
        }
        const reason = "Administrator removed Private Vault subscription access from the customer record.";
        const updated = await db.query(
          `UPDATE public.bank_users
              SET vault_subscription_status = 'inactive',
                  vault_subscription_reviewed_at = now(),
                  vault_subscription_reviewed_by_user_id = $2,
                  vault_subscription_reason = $3,
                  vault_subscription_expires_at = NULL,
                  vault_subscription_plan = NULL,
                  vault_subscription_amount_minor = NULL,
                  updated_at = now()
            WHERE id = $1
            RETURNING id, vault_subscription_status, vault_subscription_expires_at`,
          [targetUserId, claims.sub, reason],
        );
        await db.query("DELETE FROM public.bank_vault_sessions WHERE user_id = $1", [targetUserId]);
        await db.query(
          `INSERT INTO public.bank_audit_logs (actor_user_id, target_user_id, action, reason)
           VALUES ($1, $2, 'revoke_private_vault_subscription', $3)`,
          [claims.sub, targetUserId, reason],
        );
        await db.query("COMMIT"); tx = false;
        return json({
          userId: String(updated.rows[0].id),
          status: String(updated.rows[0].vault_subscription_status),
          expiresAt: updated.rows[0].vault_subscription_expires_at
            ? new Date(updated.rows[0].vault_subscription_expires_at).toISOString()
            : null,
        });
      } catch (error) {
        if (tx) { try { await db.query("ROLLBACK"); } catch { /* best effort */ } }
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code) : "";
        if (code === "42501") return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
        console.error("DUTSTAR_ADMIN_VAULT_SUBSCRIPTION_REMOVE_FAILED", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
        return json({ error: "VAULT_SUBSCRIPTION_UPDATE_UNAVAILABLE" }, 503);
      } finally {
        try { await db.end(); } catch { /* best effort */ }
      }
    }

    // Customer-facing admin Vault access setting. These routes match the
    // generated admin client contract and keep administrator grants separate
    // from Paystack subscription state.
    if (url.pathname === "/api/bank/admin/vault-access" && request.method === "GET") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let auth;
      try { auth = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_UNAVAILABLE" }, 503); }
      if (!auth || !adminHasPermission(auth, "admin:vault:read")) return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      const search = (url.searchParams.get("search") ?? "").trim();
      if (search.length < 2 || search.length > 100) return json({ error: "INVALID_SEARCH" }, 400);
      if (!env.DB) return json({ error: "DATABASE_UNAVAILABLE" }, 503);
      const db = new Client({ connectionString: env.DB.connectionString, connectionTimeoutMillis: 5000, query_timeout: 8000 });
      let tx = false;
      try {
        await db.connect(); await db.query("BEGIN READ ONLY"); tx = true;
        await db.query("SET LOCAL ROLE dutstar_admin_read");
        const result = await db.query<{ payload: unknown }>(
          "SELECT private.dutstar_admin_vault_access_search_v1($1) AS payload", [search],
        );
        await db.query("COMMIT"); tx = false;
        return json(result.rows[0]?.payload ?? { items: [] });
      } catch (error) {
        if (tx) { try { await db.query("ROLLBACK"); } catch { /* best effort */ } }
        console.error("DUTSTAR_ADMIN_VAULT_ACCESS_SEARCH_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "ADMIN_VAULT_ACCESS_UNAVAILABLE" }, 503);
      } finally { try { await db.end(); } catch { /* best effort */ } }
    }

    const vaultGrantMatch = url.pathname.match(/^\/api\/bank\/admin\/users\/([^/]+)\/vault-access\/(grant|revoke)$/);
    if (vaultGrantMatch && request.method === "POST") {
      const claims = await verifyClerkSession(request, env);
      if (!claims?.sub) return json({ error: "UNAUTHENTICATED" }, 401);
      let auth;
      try { auth = await getAdminAuthorization(claims.sub, env); }
      catch { return json({ error: "ADMIN_IDENTITY_UNAVAILABLE" }, 503); }
      if (!auth || !adminHasPermission(auth, "admin:vault:write")) return json({ error: "ADMIN_PERMISSION_DENIED" }, 403);
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; }
      catch { return json({ error: "INVALID_JSON" }, 400); }
      const grant = vaultGrantMatch[2] === "grant";
      const allowed = grant ? ["transactionPin", "confirmed", "duration"] : ["transactionPin", "confirmed"];
      if (Object.keys(body).some((key) => !allowed.includes(key)) ||
          body.confirmed !== true ||
          typeof body.transactionPin !== "string" || !/^\d{6}$/.test(body.transactionPin) ||
          (grant && !["7d", "30d", "90d", "permanent"].includes(String(body.duration)))) {
        return json({ error: "INVALID_VAULT_ACCESS_REQUEST" }, 400);
      }
      let targetUserId: string;
      try { targetUserId = decodeURIComponent(vaultGrantMatch[1]); }
      catch { return json({ error: "INVALID_CUSTOMER_ID" }, 400); }
      if (!targetUserId || targetUserId.length > 128 || targetUserId.includes("/")) return json({ error: "INVALID_CUSTOMER_ID" }, 400);
      if (!grant && targetUserId === claims.sub) return json({ error: "SELF_REVOCATION_NOT_ALLOWED" }, 409);
      const pin = await verifyAdminActorTransactionPin(env, claims.sub, body.transactionPin);
      if (pin === "locked") return json({ error: "PIN_LOCKED" }, 429);
      if (pin === "invalid") return json({ error: "TRANSACTION_PIN_INCORRECT" }, 403);
      if (pin !== "valid") return json({ error: "ADMIN_TRANSACTION_PIN_NOT_CONFIGURED" }, 409);
      const duration = grant ? String(body.duration) : null;
      const durationMs: Record<string, number | null> = {
        "7d": 7 * 86400000, "30d": 30 * 86400000, "90d": 90 * 86400000, permanent: null,
      };
      const expiresAt = grant && duration && durationMs[duration] !== null
        ? new Date(Date.now() + (durationMs[duration] ?? 0)).toISOString() : null;
      const reason = grant
        ? "Administrator granted Private Vault access for " + (duration === "permanent" ? "an unlimited duration" : duration) + "."
        : "Administrator revoked the Private Vault admin access grant.";
      if (!env.DB) return json({ error: "DATABASE_UNAVAILABLE" }, 503);
      const db = new Client({ connectionString: env.DB.connectionString, connectionTimeoutMillis: 5000, query_timeout: 12000 });
      let tx = false;
      try {
        await db.connect(); await db.query("BEGIN"); tx = true;
        await db.query("SET LOCAL ROLE dutstar_admin_write");
        const result = await db.query<{ payload: unknown }>(grant
          ? "SELECT private.dutstar_admin_vault_entitlement_grant_v1($1,$2,$3,$4::timestamptz) AS payload"
          : "SELECT private.dutstar_admin_vault_entitlement_revoke_v1($1,$2,$3) AS payload",
          grant ? [claims.sub, targetUserId, reason, expiresAt] : [claims.sub, targetUserId, reason]);
        await db.query("COMMIT"); tx = false;
        return json(result.rows[0]?.payload ?? {}, grant ? 200 : 200);
      } catch (error) {
        if (tx) { try { await db.query("ROLLBACK"); } catch { /* best effort */ } }
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code) : "";
        if (code === "P0002") return json({ error: grant ? "CUSTOMER_NOT_FOUND" : "VAULT_ENTITLEMENT_NOT_FOUND" }, 404);
        if (code === "22023") return json({ error: "INVALID_VAULT_ACCESS_REQUEST" }, 400);
        console.error("DUTSTAR_ADMIN_VAULT_ACCESS_MUTATION_FAILED", { errorType: error instanceof Error ? error.name : "unknown" });
        return json({ error: "VAULT_ACCESS_UPDATE_UNAVAILABLE" }, 503);
      } finally { try { await db.end(); } catch { /* best effort */ } }
    }

    // Admin Vault entitlement lifecycle: allowlist + role permission + administrator PIN.
    if ((url.pathname === "/api/bank/admin/vault-entitlements" && request.method === "POST") ||
        (/^\/api\/bank\/admin\/vault-entitlements\/[^/]+$/.test(url.pathname) && request.method === "DELETE")) {
      const claims = await verifyClerkSession(request,env);
      if (!claims?.sub) return json({error:"UNAUTHENTICATED"},401);
      let auth;
      try { auth=await getAdminAuthorization(claims.sub,env); } catch { return json({error:"ADMIN_IDENTITY_UNAVAILABLE"},503); }
      if (!auth || !adminHasPermission(auth,"admin:vault:write")) return json({error:"ADMIN_PERMISSION_DENIED"},403);
      let body: Record<string,unknown>={};
      try { body=await request.json() as Record<string,unknown>; } catch { return json({error:"INVALID_JSON"},400); }
      const grant=request.method==="POST";
      const allowed=grant?["userId","reason","expiresAt","transactionPin"]:["reason","transactionPin"];
      if (Object.keys(body).some(k=>!allowed.includes(k)) ||
          (grant && (typeof body.userId!=="string" || body.userId.length<1 || body.userId.length>128)) ||
          typeof body.reason!=="string" || body.reason.trim().length<10 || body.reason.trim().length>500 ||
          typeof body.transactionPin!=="string" || !/^\d{6}$/.test(body.transactionPin) ||
          (grant && body.expiresAt!=null && (typeof body.expiresAt!=="string" || !Number.isFinite(Date.parse(body.expiresAt))))) {
        return json({error:"INVALID_VAULT_ENTITLEMENT_REQUEST"},400);
      }
      const pin=await verifyAdminActorTransactionPin(env,claims.sub,body.transactionPin);
      if (pin==="locked") return json({error:"PIN_LOCKED"},429);
      if (pin==="invalid") return json({error:"TRANSACTION_PIN_INCORRECT"},403);
      if (pin!=="valid") return json({error:"ADMIN_TRANSACTION_PIN_NOT_CONFIGURED"},409);
      let target=grant?String(body.userId):decodeURIComponent(url.pathname.split("/").pop()??"");
      if (!target || target.length>128 || target.includes("/")) return json({error:"INVALID_CUSTOMER_ID"},400);
      const expiry=grant && typeof body.expiresAt==="string"?new Date(body.expiresAt):null;
      if (expiry && expiry.getTime()<=Date.now()) return json({error:"INVALID_EXPIRY"},400);
      if (!env.DB) return json({error:"DATABASE_UNAVAILABLE"},503);
      const db=new Client({connectionString:env.DB.connectionString,connectionTimeoutMillis:5000,query_timeout:12000});
      let tx=false;
      try {
        await db.connect(); await db.query("BEGIN"); tx=true; await db.query("SET LOCAL ROLE dutstar_admin_write");
        const r=await db.query<{payload:unknown}>(grant
          ?"SELECT private.dutstar_admin_vault_entitlement_grant_v1($1,$2,$3,$4::timestamptz) payload"
          :"SELECT private.dutstar_admin_vault_entitlement_revoke_v1($1,$2,$3) payload",
          grant?[claims.sub,target,body.reason.trim(),expiry?.toISOString()??null]:[claims.sub,target,body.reason.trim()]);
        await db.query("COMMIT"); tx=false; return json(r.rows[0]?.payload??{},grant?201:200);
      } catch(e) {
        if(tx)try{await db.query("ROLLBACK")}catch{}
        const code=typeof e==="object"&&e!==null&&"code"in e?String((e as {code?:unknown}).code):"";
        if(code==="P0002")return json({error:grant?"CUSTOMER_NOT_FOUND":"VAULT_ENTITLEMENT_NOT_FOUND"},404);
        return json({error:"VAULT_ENTITLEMENT_UPDATE_UNAVAILABLE"},503);
      } finally { try{await db.end()}catch{} }
    }

    // R2 Vault files: encrypted client-side, private bucket, owner-checked metadata,
    // live Vault session required for listing, upload, download and deletion.
    const vf="/api/bank/vault/files";
    if(url.pathname===vf || url.pathname.startsWith(vf+"/")){
      const claims=await verifyClerkSession(request,env);
      if(!claims?.sub)return json({error:"UNAUTHENTICATED"},401);
      const token=vaultSessionCredential(request);
      if(!token || !(await hasActiveVaultSession(env,claims.sub,token)))return json({error:"VAULT_SESSION_INVALID_OR_EXPIRED"},423);
      if(!env.PRIVATE_FILES)return json({error:"PRIVATE_FILE_STORAGE_UNAVAILABLE"},503);
      const bucket=env.PRIVATE_FILES as unknown as {
        put(key:string,value:ArrayBuffer,options?:Record<string,unknown>):Promise<unknown>;
        get(key:string):Promise<{body:ReadableStream}|null>; delete(key:string):Promise<void>;
      };
      if(vf===url.pathname && request.method==="GET"){
        try{
          const rows=await withCustomerRead(env,claims.sub,async c=>(await c.query(
            "SELECT id,file_name AS \"fileName\",size_bytes AS \"sizeBytes\",sha256,created_at AS \"createdAt\" FROM public.bank_vault_private_files WHERE user_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 100",[claims.sub])).rows);
          return json({files:rows});
        }catch{return json({error:"VAULT_FILES_UNAVAILABLE"},503);}
      }
      if(vf===url.pathname && request.method==="POST"){
        const name=(request.headers.get("x-vault-file-name")??"").replace(/[\/\\\u0000-\\u001f]/g,"").trim().slice(0,160);
        const size=Number(request.headers.get("content-length")??"0");
        if(!name || name==="." || name===".." || request.headers.get("x-vault-encrypted")!=="v1" ||
           request.headers.get("content-type")!=="application/octet-stream" || !Number.isInteger(size)||size<1||size>10485760)
          return json({error:"INVALID_ENCRYPTED_FILE_UPLOAD"},400);
        let bytes:ArrayBuffer;
        try{bytes=await request.arrayBuffer()}catch{return json({error:"INVALID_FILE_BODY"},400);}
        if(bytes.byteLength!==size)return json({error:"FILE_SIZE_MISMATCH"},400);
        const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
        const sha=Array.from(hash,b=>b.toString(16).padStart(2,"0")).join("");
        const id=crypto.randomUUID(),key=claims.sub+"/"+id;
        try{
          await bucket.put(key,bytes,{httpMetadata:{contentType:"application/octet-stream",cacheControl:"private, no-store"},customMetadata:{owner:claims.sub,encrypted:"v1"}});
          try{await withCustomerWrite(env,claims.sub,async c=>{await c.query(
            "INSERT INTO public.bank_vault_private_files(id,user_id,file_name,mime_type,size_bytes,object_key,sha256) VALUES($1,$2,$3,'application/octet-stream',$4,$5,$6)",
            [id,claims.sub,name,size,key,sha]);});}
          catch(e){try{await bucket.delete(key)}catch{} throw e;}
          return json({id,fileName:name,sizeBytes:size,sha256:sha,encrypted:true},201);
        }catch{return json({error:"VAULT_FILE_UPLOAD_FAILED"},503);}
      }
      const m=url.pathname.match(/^\/api\/bank\/vault\/files\/([0-9a-f-]{36})(?:\/(content))?$/i);
      if(!m)return json({error:"INVALID_FILE_ID"},400);
      try{
        const row=await withCustomerRead(env,claims.sub,async c=>(await c.query(
          "SELECT id,file_name,size_bytes,object_key,sha256 FROM public.bank_vault_private_files WHERE id=$1::uuid AND user_id=$2 AND deleted_at IS NULL LIMIT 1",[m[1],claims.sub])).rows[0]??null);
        if(!row)return json({error:"VAULT_FILE_NOT_FOUND"},404);
        if(request.method==="GET"&&!m[2])return json({id:row.id,fileName:row.file_name,sizeBytes:row.size_bytes,sha256:row.sha256,encrypted:true,mimeType:"application/octet-stream"});
        if(request.method==="GET"&&m[2]){
          const obj=await bucket.get(String(row.object_key)); if(!obj)return json({error:"VAULT_FILE_CONTENT_NOT_FOUND"},404);
          return new Response(obj.body,{headers:{"content-type":"application/octet-stream","cache-control":"no-store","x-content-type-options":"nosniff","content-disposition":'attachment; filename="vault-file.bin"'}});
        }
        if(request.method==="DELETE"&&!m[2]){
          await bucket.delete(String(row.object_key));
          await withCustomerWrite(env,claims.sub,async c=>{await c.query("UPDATE public.bank_vault_private_files SET deleted_at=now() WHERE id=$1::uuid AND user_id=$2 AND deleted_at IS NULL",[m[1],claims.sub]);});
          return json({deleted:true});
        }
        return json({error:"METHOD_NOT_ALLOWED"},405);
      }catch{return json({error:"VAULT_FILE_OPERATION_FAILED"},503);}
    }


    // Advanced Vault receipt/email appearance settings. The settings only affect
    // customer-facing templates; they cannot change sender domains or delivery credentials.
    if(url.pathname==="/api/bank/vault/email-settings" && (request.method==="GET"||request.method==="PATCH")){
      const claims=await verifyClerkSession(request,env);
      if(!claims?.sub)return json({error:"UNAUTHENTICATED"},401);
      const token=vaultSessionCredential(request);
      if(!token||!(await hasActiveVaultSession(env,claims.sub,token)))return json({error:"VAULT_SESSION_INVALID_OR_EXPIRED"},423);
      if(request.method==="GET"){
        try{
          const row=await withCustomerRead(env,claims.sub,async c=>(await c.query(
            "SELECT sender_name,brand_color,receipt_footer,include_reference,include_wallet_label,updated_at FROM public.bank_vault_email_settings WHERE user_id=$1",[claims.sub])).rows[0]??null);
          return json(row?{senderName:row.sender_name,brandColor:row.brand_color,receiptFooter:row.receipt_footer,includeReference:row.include_reference,includeWalletLabel:row.include_wallet_label,updatedAt:row.updated_at}:{senderName:"DUTSTAR",brandColor:"#6d28d9",receiptFooter:"",includeReference:true,includeWalletLabel:true});
        }catch{return json({error:"VAULT_EMAIL_SETTINGS_UNAVAILABLE"},503);}
      }
      let body:Record<string,unknown>;
      try{body=await request.json() as Record<string,unknown>}catch{return json({error:"INVALID_JSON"},400);}
      const keys=["senderName","brandColor","receiptFooter","includeReference","includeWalletLabel"];
      if(!Object.keys(body).length||Object.keys(body).some(k=>!keys.includes(k))||
        (body.senderName!==undefined&&(typeof body.senderName!=="string"||body.senderName.trim().length<1||body.senderName.trim().length>60))||
        (body.brandColor!==undefined&&(typeof body.brandColor!=="string"||!/^#[0-9a-fA-F]{6}$/.test(body.brandColor)))||
        (body.receiptFooter!==undefined&&(typeof body.receiptFooter!=="string"||body.receiptFooter.length>300))||
        (body.includeReference!==undefined&&typeof body.includeReference!=="boolean")||
        (body.includeWalletLabel!==undefined&&typeof body.includeWalletLabel!=="boolean"))
        return json({error:"INVALID_VAULT_EMAIL_SETTINGS"},400);
      try{
        await withCustomerWrite(env,claims.sub,async c=>{await c.query(
          "INSERT INTO public.bank_vault_email_settings(user_id,sender_name,brand_color,receipt_footer,include_reference,include_wallet_label,updated_at) VALUES($1,coalesce($2,'DUTSTAR'),coalesce($3,'#6d28d9'),coalesce($4,''),coalesce($5,true),coalesce($6,true),now()) ON CONFLICT(user_id) DO UPDATE SET sender_name=coalesce($2,bank_vault_email_settings.sender_name),brand_color=coalesce($3,bank_vault_email_settings.brand_color),receipt_footer=coalesce($4,bank_vault_email_settings.receipt_footer),include_reference=coalesce($5,bank_vault_email_settings.include_reference),include_wallet_label=coalesce($6,bank_vault_email_settings.include_wallet_label),updated_at=now()",
          [claims.sub,typeof body.senderName==="string"?body.senderName.trim():null,typeof body.brandColor==="string"?body.brandColor:null,typeof body.receiptFooter==="string"?body.receiptFooter:null,typeof body.includeReference==="boolean"?body.includeReference:null,typeof body.includeWalletLabel==="boolean"?body.includeWalletLabel:null]);});
        return json({updated:true});
      }catch{return json({error:"VAULT_EMAIL_SETTINGS_UPDATE_FAILED"},503);}
    }


    // Push subscription lifecycle stores endpoint/key material encrypted at rest.
    if(url.pathname==="/api/bank/push/subscriptions" && (request.method==="GET"||request.method==="POST")){
      const claims=await verifyClerkSession(request,env);
      if(!claims?.sub)return json({error:"UNAUTHENTICATED"},401);
      if(request.method==="GET"){
        try{const rows=await withCustomerRead(env,claims.sub,async c=>(await c.query(
          "SELECT id,device_label AS \"deviceLabel\",created_at AS \"createdAt\",last_used_at AS \"lastUsedAt\" FROM public.bank_push_subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30",[claims.sub])).rows);
          return json({subscriptions:rows,deliveryConfigured:Boolean(env.PUSH_VAPID_PUBLIC_KEY&&env.PUSH_VAPID_PRIVATE_KEY&&env.PUSH_VAPID_SUBJECT)});
        }catch{return json({error:"PUSH_SUBSCRIPTIONS_UNAVAILABLE"},503);}
      }
      let body:Record<string,unknown>;
      try{body=await request.json() as Record<string,unknown>}catch{return json({error:"INVALID_JSON"},400);}
      if(Object.keys(body).some(k=>!["endpoint","keys","deviceLabel"].includes(k))||
        typeof body.endpoint!=="string"||body.endpoint.length>2048||
        typeof body.keys!=="object"||body.keys===null||Array.isArray(body.keys)||
        typeof (body.keys as Record<string,unknown>).p256dh!=="string"||
        typeof (body.keys as Record<string,unknown>).auth!=="string"||
        (body.deviceLabel!==undefined&&(typeof body.deviceLabel!=="string"||body.deviceLabel.trim().length>80)))
        return json({error:"INVALID_PUSH_SUBSCRIPTION"},400);
      let endpoint:URL;
      try{endpoint=new URL(body.endpoint)}catch{return json({error:"INVALID_PUSH_ENDPOINT"},400);}
      const keys=body.keys as {p256dh:string;auth:string};
      if(endpoint.protocol!=="https:"||!/^[A-Za-z0-9_-]{80,100}$/.test(keys.p256dh)||
        !/^[A-Za-z0-9_-]{20,30}$/.test(keys.auth))return json({error:"INVALID_PUSH_SUBSCRIPTION"},400);
      try{
        const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(endpoint.href)));
        const hash=Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("");
        const encrypted=await encryptPushSubscription(claims.sub,hash,JSON.stringify({endpoint:endpoint.href,keys}),env);
        const id=crypto.randomUUID(),label=typeof body.deviceLabel==="string"&&body.deviceLabel.trim()?body.deviceLabel.trim():"This device";
        await withCustomerWrite(env,claims.sub,async c=>{await c.query(
          "INSERT INTO public.bank_push_subscriptions(id,user_id,endpoint_hash,encrypted_subscription,device_label) VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,endpoint_hash) DO UPDATE SET encrypted_subscription=excluded.encrypted_subscription,device_label=excluded.device_label,last_used_at=now()",
          [id,claims.sub,hash,encrypted,label]);});
        return json({registered:true,deliveryConfigured:Boolean(env.PUSH_VAPID_PUBLIC_KEY&&env.PUSH_VAPID_PRIVATE_KEY&&env.PUSH_VAPID_SUBJECT)},201);
      }catch{return json({error:"PUSH_SUBSCRIPTION_SAVE_FAILED"},503);}
    }
    const pushDelete=url.pathname.match(/^\/api\/bank\/push\/subscriptions\/([0-9a-f-]{36})$/i);
    if(pushDelete&&request.method==="DELETE"){
      const claims=await verifyClerkSession(request,env);
      if(!claims?.sub)return json({error:"UNAUTHENTICATED"},401);
      try{const result=await withCustomerWrite(env,claims.sub,async c=>c.query("DELETE FROM public.bank_push_subscriptions WHERE id=$1::uuid AND user_id=$2",[pushDelete[1],claims.sub]));
        if(!result.rowCount)return json({error:"PUSH_SUBSCRIPTION_NOT_FOUND"},404);return json({deleted:true});
      }catch{return json({error:"PUSH_SUBSCRIPTION_DELETE_FAILED"},503);}
    }
    if(url.pathname==="/api/bank/push/test"&&request.method==="POST"){
      const claims=await verifyClerkSession(request,env);
      if(!claims?.sub)return json({error:"UNAUTHENTICATED"},401);
      if(!env.PUSH_VAPID_PUBLIC_KEY||!env.PUSH_VAPID_PRIVATE_KEY||!env.PUSH_VAPID_SUBJECT)return json({error:"PUSH_DELIVERY_NOT_CONFIGURED"},503);
      try{
        const subscriptions=await withCustomerRead(env,claims.sub,async c=>(await c.query(
          "SELECT id,endpoint_hash,encrypted_subscription FROM public.bank_push_subscriptions WHERE user_id=$1 LIMIT 30",[claims.sub])).rows);
        if(!subscriptions.length)return json({error:"NO_PUSH_SUBSCRIPTIONS"},404);
        let delivered=0,expired=0;
        for(const sub of subscriptions){
          try{
            const payload=JSON.parse(await decryptPushSubscription(claims.sub,String(sub.endpoint_hash),String(sub.encrypted_subscription),env)) as {endpoint:string};
            const status=await sendPushWakeup(payload.endpoint,env);
            if(status>=200&&status<300){delivered++;await withCustomerWrite(env,claims.sub,async c=>{await c.query("UPDATE public.bank_push_subscriptions SET last_used_at=now() WHERE id=$1",[sub.id]);});}
            else if(status===404||status===410){expired++;await withCustomerWrite(env,claims.sub,async c=>{await c.query("DELETE FROM public.bank_push_subscriptions WHERE id=$1 AND user_id=$2",[sub.id,claims.sub]);});}
          }catch(error){if(error instanceof Error&&error.message==="PUSH_DELIVERY_NOT_CONFIGURED")throw error;}
        }
        return json({delivered,expired,total:subscriptions.length,delivery:"empty-payload-wakeup"});
      }catch(error){return json({error:error instanceof Error&&error.message==="PUSH_DELIVERY_NOT_CONFIGURED"?"PUSH_DELIVERY_NOT_CONFIGURED":"PUSH_DELIVERY_FAILED"},503);}
    }


    // Customer, wallet and transaction administration mutations. Each request
    // is allowlist/role gated, requires the admin's transaction PIN, and calls
    // one fixed-purpose audited SQL capability under dutstar_admin_write.

    // Administrator financial operations and account-recovery handoffs.
    const adminFinanceMatch=url.pathname.match(/^\/api\/bank\/admin\/transactions\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/(process|funding-review)$/i);
    const adminPinResetMatch=url.pathname.match(/^\/api\/bank\/admin\/users\/([^/]+)\/transaction-pin\/reset$/);
    const adminFundingCreateMatch=url.pathname.match(/^\/api\/bank\/admin\/users\/([^/]+)\/funding$/);
    const adminPasswordResetMatch=url.pathname.match(/^\/api\/bank\/admin\/users\/([^/]+)\/password-reset$/);
    const adminCurrencyPreview=url.pathname==="/api/bank/admin/wallet-currency-migration/preview"&&request.method==="GET";
    const adminCurrencyConvert=url.pathname==="/api/bank/admin/wallet-currency-migration"&&request.method==="POST";
    const adminTransactionCorrection=url.pathname.match(/^\/api\/bank\/admin\/transactions\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i)&&request.method==="PATCH";
    const adminTransactionReverseMatch=url.pathname.match(/^\/api\/bank\/admin\/transactions\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/reverse$/i)&&request.method==="POST";
    if((adminFinanceMatch&&request.method==="POST")||adminPinResetMatch&&request.method==="POST"||adminFundingCreateMatch&&request.method==="POST"||adminPasswordResetMatch&&request.method==="POST"||adminCurrencyPreview||adminCurrencyConvert||adminTransactionCorrection||adminTransactionReverseMatch){
      const claims=await verifyClerkSession(request,env);
      if(!claims?.sub)return json({error:"UNAUTHENTICATED"},401);
      let authorization;
      try{authorization=await getAdminAuthorization(claims.sub,env)}catch{return json({error:"ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE"},503);}
      if(!authorization)return json({error:"ADMIN_ACCESS_DENIED"},403);
      const needed=adminFinanceMatch?(adminFinanceMatch[2]==="funding-review"?"admin:funding:review":"admin:transactions:write")
        :adminFundingCreateMatch?"admin:funding:review":adminPinResetMatch||adminPasswordResetMatch?"admin:customers:write"
        :adminCurrencyPreview||adminCurrencyConvert?"admin:accounts:write":"admin:transactions:write";
      if(!adminHasPermission(authorization,needed))return json({error:"ADMIN_PERMISSION_DENIED"},403);
      if(!env.DB)return json({error:"DATABASE_UNAVAILABLE"},503);
      const body=(!adminCurrencyPreview)?await request.clone().json().catch(()=>null):null;
      if(!adminCurrencyPreview&&(!body||typeof body!=="object"||Array.isArray(body)))return json({error:"INVALID_JSON"},400);
      const b=(body??{}) as Record<string,unknown>;
      const target=adminFinanceMatch?adminFinanceMatch[1]:adminPinResetMatch?decodeURIComponent(adminPinResetMatch[1]):adminFundingCreateMatch?decodeURIComponent(adminFundingCreateMatch[1]):adminPasswordResetMatch?decodeURIComponent(adminPasswordResetMatch[1]):adminTransactionCorrection?adminTransactionCorrection[1]:adminTransactionReverseMatch?adminTransactionReverseMatch[1]:null;
      if(target&&(!target||target.length>128||target.includes("/")||((adminFinanceMatch||adminTransactionCorrection)&&! /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(target))))return json({error:"INVALID_TARGET_ID"},400);
      if(adminPasswordResetMatch&&target===claims.sub)return json({error:"USE_SELF_SERVICE_PASSWORD_RECOVERY"},400);
      if(adminPasswordResetMatch&&b.confirmed!==true)return json({error:"CONFIRM_PASSWORD_RESET"},400);
      const needsPin=!adminPasswordResetMatch&&!adminCurrencyPreview;
      if(needsPin){
        if(typeof b.transactionPin!=="string"||!/^\d{6}$/.test(b.transactionPin))return json({error:"TRANSACTION_PIN_REQUIRED"},400);
        const pin=await verifyAdminActorTransactionPin(env,claims.sub,b.transactionPin);
        if(pin==="locked")return json({error:"PIN_LOCKED"},429);
        if(pin==="invalid")return json({error:"TRANSACTION_PIN_INCORRECT"},403);
        if(pin!=="valid")return json({error:"ADMIN_TRANSACTION_PIN_NOT_CONFIGURED"},409);
      }
      const reason=typeof b.reason==="string"?b.reason.trim():"";
      if(!adminCurrencyPreview&&(!reason||reason.length<8||reason.length>500))return json({error:"ADMIN_REASON_REQUIRED"},400);
      const invoke=async(action:string,id:string|null,payload:Record<string,unknown>)=>{
        const db=new Client({connectionString:env.DB!.connectionString,connectionTimeoutMillis:5000,query_timeout:15000});
        let tx=false;
        try{
          await db.connect();await db.query("BEGIN");tx=true;await db.query("SET LOCAL ROLE dutstar_admin_write");
          const r=await db.query<{payload:unknown}>("SELECT private.dutstar_admin_finance_mutation_v1($1,$2,$3::uuid,$4::jsonb) payload",[action,claims.sub,id,JSON.stringify(payload)]);
          await db.query("COMMIT");tx=false;return r.rows[0]?.payload??{success:true};
        }catch(e){
          if(tx)try{await db.query("ROLLBACK")}catch{}
          const c=typeof e==="object"&&e!==null&&"code"in e?String((e as {code?:unknown}).code):"";
          if(c==="P0002")throw new Error("NOT_FOUND");
          if(c==="22023"||c==="22007")throw new Error("INVALID");
          if(c==="42501")throw new Error("RESTRICTED");
          if(c==="55000"||c==="23505"||c==="40001")throw new Error("CONFLICT");
          throw new Error("UNAVAILABLE");
        }finally{try{await db.end()}catch{}}
      };
      if(adminFinanceMatch){
        try{return json(await invoke(adminFinanceMatch[2]==="process"?"process_transfer":"review_funding",adminFinanceMatch[1],{reason,decision:b.decision}));}
        catch(e){const m=e instanceof Error?e.message:"UNAVAILABLE";return json({error:m==="NOT_FOUND"?"TRANSACTION_NOT_FOUND":m==="INVALID"?"INVALID_FINANCE_REQUEST":m==="RESTRICTED"?"FINANCE_OPERATION_RESTRICTED":m==="CONFLICT"?"FINANCE_OPERATION_CONFLICT":"FINANCE_OPERATION_UNAVAILABLE"},m==="NOT_FOUND"?404:m==="INVALID"?400:m==="RESTRICTED"?403:m==="CONFLICT"?409:503);}
      }
      if(adminPinResetMatch){
        try{return json(await invoke("reset_pin",null,{userId:target,reason}));}
        catch(e){const m=e instanceof Error?e.message:"UNAVAILABLE";return json({error:m==="NOT_FOUND"?"CUSTOMER_NOT_FOUND":m==="INVALID"?"INVALID_PIN_RESET":m==="RESTRICTED"?"RESET_NOT_ALLOWED":"PIN_RESET_UNAVAILABLE"},m==="NOT_FOUND"?404:m==="INVALID"?400:m==="RESTRICTED"?403:503);}
      }
      if(adminPasswordResetMatch){
        if(!env.CLERK_SECRET_KEY)return json({error:"CLERK_RECOVERY_UNAVAILABLE"},503);
        const headers={Authorization:"Bearer "+env.CLERK_SECRET_KEY,"Content-Type":"application/json"};
        const base="https://api.clerk.com/v1";
        try{
          const userResponse=await fetch(base+"/users/"+encodeURIComponent(target!),{headers});
          if(!userResponse.ok)return json({error:userResponse.status===404?"CUSTOMER_NOT_FOUND":"CLERK_RECOVERY_UNAVAILABLE"},userResponse.status===404?404:503);
          const identity=await userResponse.json() as {email_addresses?:Array<{id:string;email_address:string;verification?:{status:string}}>;primary_email_address_id?:string;public_metadata?:Record<string,unknown>};
          const primary=identity.email_addresses?.find(x=>x.id===identity.primary_email_address_id);
          if(!primary||primary.verification?.status!=="verified")return json({error:"VERIFIED_PRIMARY_EMAIL_REQUIRED"},409);
          const requestedAt=new Date().toISOString();
          const metadata={...(identity.public_metadata??{}),globusPasswordResetRequiredAt:requestedAt,dutstarPasswordResetRequiredAt:requestedAt};
          const update=await fetch(base+"/users/"+encodeURIComponent(target!)+"/metadata",{method:"PATCH",headers,body:JSON.stringify({public_metadata:metadata})});
          if(!update.ok)return json({error:"CLERK_RECOVERY_UNAVAILABLE"},503);
          const sessionsResponse=await fetch(base+"/sessions?user_id="+encodeURIComponent(target!)+"&status=active&limit=100",{headers});
          if(sessionsResponse.ok){
            const sessionData=await sessionsResponse.json() as {data?:Array<{id:string}>};
            for(const session of sessionData.data??[])await fetch(base+"/sessions/"+encodeURIComponent(session.id)+"/revoke",{method:"POST",headers}).catch(()=>null);
          }
          const audit=await invoke("password_reset_audit",null,{userId:target,reason});
          return json({recoveryRequested:true,customerId:target,delivery:"Use Clerk's configured password recovery flow; no password was set by the administrator.",audit});
        }catch{return json({error:"CLERK_RECOVERY_UNAVAILABLE"},503);}
      }
      if(adminTransactionReverseMatch){
        try{return json(await invoke("reverse_transaction",adminTransactionReverseMatch[1],{reason}));}
        catch(e){const m=e instanceof Error?e.message:"UNAVAILABLE";return json({error:m==="NOT_FOUND"?"TRANSACTION_NOT_FOUND":m==="INVALID"?"INVALID_REVERSAL":m==="RESTRICTED"?"REVERSAL_NOT_ALLOWED":m==="CONFLICT"?"REVERSAL_CONFLICT":"TRANSACTION_REVERSAL_UNAVAILABLE"},m==="NOT_FOUND"?404:m==="INVALID"?400:m==="RESTRICTED"?403:m==="CONFLICT"?409:503);}
      }
      if(adminFundingCreateMatch&&request.method==="POST"){
        if(typeof b.direction!=="string"||!["credit","debit"].includes(b.direction)||typeof b.currency!=="string"||!["USD","EUR","GBP","NGN","CAD","AUD"].includes(b.currency)||typeof b.amountMinor!=="string"||!/^[1-9][0-9]{0,17}$/.test(b.amountMinor)||typeof b.idempotencyKey!=="string"||!/^[A-Za-z0-9._:-]{8,100}$/.test(b.idempotencyKey)||typeof b.senderName!=="string"||!b.senderName.trim()||b.senderName.length>120||typeof b.description!=="string"||!b.description.trim()||b.description.length>240||(b.internalReference!==undefined&&b.internalReference!==null&&(typeof b.internalReference!=="string"||b.internalReference.length>120)))return json({error:"INVALID_FUNDING_REQUEST"},400);
        try{return json(await invoke("create_funding_request",null,{userId:target,direction:b.direction,currency:b.currency,amountMinor:b.amountMinor,idempotencyKey:b.idempotencyKey,senderName:b.senderName.trim(),description:b.description.trim(),internalReference:b.internalReference??null,reason}));}
        catch(e){const m=e instanceof Error?e.message:"UNAVAILABLE";return json({error:m==="NOT_FOUND"?"CUSTOMER_NOT_FOUND":m==="INVALID"?"INVALID_FUNDING_REQUEST":m==="RESTRICTED"?"FUNDING_RESTRICTED":m==="CONFLICT"?"FUNDING_CONFLICT":"FUNDING_REQUEST_UNAVAILABLE"},m==="NOT_FOUND"?404:m==="INVALID"?400:m==="RESTRICTED"?403:m==="CONFLICT"?409:503);}
      }
      if(adminTransactionCorrection){
        if((b.transactionDate!==undefined&&b.transactionDate!==null&&b.transactionDate!==""&&(typeof b.transactionDate!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(b.transactionDate)||Number.isNaN(Date.parse(b.transactionDate+"T00:00:00Z"))))||
           (b.description!==undefined&&typeof b.description!=="string")||(b.adminNotes!==undefined&&b.adminNotes!==null&&typeof b.adminNotes!=="string"))return json({error:"INVALID_CORRECTION_FIELDS"},400);
        try{return json(await invoke("correct_transaction",target,{reason,transactionDate:b.transactionDate,description:b.description,adminNotes:b.adminNotes}));}
        catch(e){const m=e instanceof Error?e.message:"UNAVAILABLE";return json({error:m==="NOT_FOUND"?"TRANSACTION_NOT_FOUND":m==="INVALID"?"INVALID_CORRECTION":m==="CONFLICT"?"POSTED_TRANSACTION_IMMUTABLE":"TRANSACTION_CORRECTION_UNAVAILABLE"},m==="NOT_FOUND"?404:m==="INVALID"?400:m==="CONFLICT"?409:503);}
      }
      // The preview and conversion use the same live public FX provider. A
      // second rate lookup is required at confirmation to reject stale quotes.

      if(adminCurrencyConvert&&Array.isArray(b.conversions)){
        const conversions=b.conversions as Array<Record<string,unknown>>;
        if(conversions.length<1||conversions.length>25)return json({error:"CONVERSIONS_MUST_CONTAIN_1_TO_25_WALLETS"},400);
        const ids=conversions.map(x=>x.walletId);
        if(ids.some(x=>typeof x!=="string"||!/^[0-9a-f-]{36}$/i.test(x))||new Set(ids).size!==ids.length)return json({error:"INVALID_OR_DUPLICATE_WALLET_ID"},400);
        const toMinor=(value:unknown):string|null=>{
          if(typeof value!=="string"&&typeof value!=="number")return null;
          const raw=String(value).trim();
          if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/.test(raw))return null;
          const clean=raw.replace(/,/g,""),parts=clean.split(".");
          return (BigInt(parts[0])*100n+BigInt((parts[1]??"").padEnd(2,"0")||"0")).toString();
        };
        const db=new Client({connectionString:env.DB.connectionString,connectionTimeoutMillis:5000,query_timeout:20000});
        let tx=false;
        try{
          await db.connect();
          const q=await db.query("SELECT w.id,w.user_id,w.currency,w.status,u.account_status,coalesce(sum(CASE WHEN l.side='credit' THEN l.amount_minor ELSE -l.amount_minor END),0)::text balance_minor,(SELECT EXISTS(SELECT 1 FROM public.bank_transactions t WHERE t.status='pending' AND (t.from_wallet_id=w.id OR t.to_wallet_id=w.id))) has_pending,(SELECT EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=w.user_id AND (r.wallet_id IS NULL OR r.wallet_id=w.id) AND r.status='active' AND r.effective_at<=now() AND (r.expires_at IS NULL OR r.expires_at>now()))) has_restriction FROM public.bank_wallets w JOIN public.bank_users u ON u.id=w.user_id LEFT JOIN public.bank_ledger_entries l ON l.wallet_id=w.id WHERE w.id=ANY($1::uuid[]) GROUP BY w.id,u.account_status",[ids]);
          const byId=new Map(q.rows.map((row:any)=>[row.id,row]));
          const prepared:Array<{id:string;balance:string;rate:number;currency:string;key:string}>=[];
          const rateCache=new Map<string,number>();
          for(const item of conversions){
            const wallet=byId.get(item.walletId) as any;
            if(!wallet||wallet.currency==="USD"||wallet.status!=="active"||wallet.account_status!=="active"||BigInt(wallet.balance_minor)<=0n||wallet.has_pending||wallet.has_restriction)return json({error:"ONE_OR_MORE_WALLETS_NOT_ELIGIBLE",walletId:item.walletId},409);
            const expected=typeof item.expectedBalanceMinor==="string"&&/^\d{1,18}$/.test(item.expectedBalanceMinor)?item.expectedBalanceMinor:toMinor(item.sourceAmount);
            const providedRate=Number(item.exchangeRate);
            if(!expected||expected!==wallet.balance_minor||!Number.isFinite(providedRate)||providedRate<=0)return json({error:"BALANCE_OR_RATE_INVALID_REFRESH_PREVIEW",walletId:item.walletId},409);
            let rate=rateCache.get(wallet.currency);
            if(rate===undefined){
              const response=await fetch("https://open.er-api.com/v6/latest/"+encodeURIComponent(wallet.currency));
              if(!response.ok)return json({error:"LIVE_EXCHANGE_RATE_UNAVAILABLE"},503);
              const data=await response.json() as {result?:string;time_last_update_unix?:number;rates?:Record<string,number>};
              rate=data.rates?.USD;
              if(data.result!=="success"||typeof rate!=="number"||!Number.isFinite(rate)||rate<=0||!data.time_last_update_unix||Date.now()/1000-data.time_last_update_unix>7*86400)return json({error:"LIVE_EXCHANGE_RATE_UNAVAILABLE"},503);
              rateCache.set(wallet.currency,rate);
            }
            if(Math.abs(rate-providedRate)>Math.max(rate*0.0005,0.00000001))return json({error:"EXCHANGE_RATE_CHANGED_REFRESH_PREVIEW",walletId:item.walletId},409);
            prepared.push({id:item.walletId as string,balance:expected,rate,currency:wallet.currency,key:"fxmig-"+(item.walletId as string)});
          }
          await db.query("BEGIN");tx=true;await db.query("SET LOCAL ROLE dutstar_admin_write");
          const results=[];
          for(const item of prepared){
            const payload={walletId:item.id,expectedBalanceMinor:item.balance,rate:String(item.rate),idempotencyKey:item.key,reason};
            const result=await db.query<{payload:unknown}>("SELECT private.dutstar_admin_finance_mutation_v1('convert_wallet',$1,NULL,$2::jsonb) payload",[claims.sub,JSON.stringify(payload)]);
            results.push(result.rows[0]?.payload);
          }
          await db.query("COMMIT");tx=false;return json({converted:results.length,results});
        }catch(error){
          if(tx)try{await db.query("ROLLBACK")}catch{}
          const c=typeof error==="object"&&error!==null&&"code"in error?String((error as {code?:unknown}).code):"";
          if(c==="22023"||c==="22007")return json({error:"INVALID_CONVERSION_REQUEST"},400);
          if(c==="42501")return json({error:"CONVERSION_RESTRICTED"},403);
          if(c==="55000"||c==="23505"||c==="40001")return json({error:"CONVERSION_CONFLICT_REFRESH_PREVIEW"},409);
          return json({error:"CURRENCY_CONVERSION_UNAVAILABLE"},503);
        }finally{try{await db.end()}catch{}}
      }
      const walletId=adminCurrencyPreview?url.searchParams.get("walletId"):b.walletId;
      if(typeof walletId!=="string"||!/^[0-9a-f-]{36}$/i.test(walletId))return json({error:"VALID_WALLET_ID_REQUIRED"},400);
      const db=new Client({connectionString:env.DB.connectionString,connectionTimeoutMillis:5000,query_timeout:12000});
      let wallet;
      try{await db.connect();const q=await db.query("SELECT w.id,w.user_id,w.currency,w.status,u.account_status,coalesce(sum(CASE WHEN l.side='credit' THEN l.amount_minor ELSE -l.amount_minor END),0)::text balance_minor,(SELECT EXISTS(SELECT 1 FROM public.bank_transactions t WHERE t.status='pending' AND (t.from_wallet_id=w.id OR t.to_wallet_id=w.id))) has_pending,(SELECT EXISTS(SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=w.user_id AND (r.wallet_id IS NULL OR r.wallet_id=w.id) AND r.status='active' AND r.effective_at<=now() AND (r.expires_at IS NULL OR r.expires_at>now()))) has_restriction FROM public.bank_wallets w JOIN public.bank_users u ON u.id=w.user_id LEFT JOIN public.bank_ledger_entries l ON l.wallet_id=w.id WHERE w.id=$1 GROUP BY w.id,u.account_status",[walletId]);wallet=q.rows[0];}
      catch{return json({error:"CURRENCY_MIGRATION_PREVIEW_UNAVAILABLE"},503);}finally{try{await db.end()}catch{}}
      if(!wallet)return json({error:"WALLET_NOT_FOUND"},404);
      if(wallet.currency==="USD"||wallet.status!=="active"||wallet.account_status!=="active"||BigInt(wallet.balance_minor)<=0n||wallet.has_pending||wallet.has_restriction)return json({error:"WALLET_NOT_ELIGIBLE"},409);
      let quote:unknown;
      try{const rateResponse=await fetch("https://open.er-api.com/v6/latest/"+encodeURIComponent(wallet.currency));if(!rateResponse.ok)throw new Error("rate");quote=await rateResponse.json();}
      catch{return json({error:"LIVE_EXCHANGE_RATE_UNAVAILABLE"},503);}
      const rateData=quote as {result?:string;time_last_update_unix?:number;rates?:Record<string,number>};
      const rate=rateData.rates?.USD;
      if(rateData.result!=="success"||typeof rate!=="number"||!Number.isFinite(rate)||rate<=0||!rateData.time_last_update_unix||Date.now()/1000-rateData.time_last_update_unix>7*86400)return json({error:"LIVE_EXCHANGE_RATE_UNAVAILABLE"},503);
      if(adminCurrencyPreview)return json({walletId:wallet.id,currency:wallet.currency,sourceBalanceMinor:wallet.balance_minor,targetCurrency:"USD",exchangeRate:rate,rateUpdatedAt:rateData.time_last_update_unix?new Date(rateData.time_last_update_unix*1000).toISOString():null,requiresTransactionPin:true,confirmEndpoint:"POST /api/bank/admin/wallet-currency-migration"});
      if(typeof b.expectedBalanceMinor!=="string"||!/^\d{1,18}$/.test(b.expectedBalanceMinor)||typeof b.exchangeRate!=="number"||!Number.isFinite(b.exchangeRate)||typeof b.idempotencyKey!=="string"||!/^[A-Za-z0-9._:-]{8,100}$/.test(b.idempotencyKey))return json({error:"INVALID_CONVERSION_CONFIRMATION"},400);
      if(wallet.balance_minor!==b.expectedBalanceMinor||Math.abs(rate-b.exchangeRate)>Math.max(rate*0.0005,0.00000001))return json({error:"BALANCE_OR_RATE_CHANGED_REFRESH_PREVIEW"},409);
      try{return json(await invoke("convert_wallet",null,{walletId,expectedBalanceMinor:b.expectedBalanceMinor,rate:String(rate),idempotencyKey:b.idempotencyKey,reason}));}
      catch(e){const m=e instanceof Error?e.message:"UNAVAILABLE";return json({error:m==="NOT_FOUND"?"WALLET_NOT_FOUND":m==="INVALID"?"INVALID_CONVERSION":m==="RESTRICTED"?"CONVERSION_RESTRICTED":m==="CONFLICT"?"CONVERSION_CONFLICT":"CURRENCY_CONVERSION_UNAVAILABLE"},m==="NOT_FOUND"?404:m==="INVALID"?400:m==="RESTRICTED"?403:m==="CONFLICT"?409:503);}
    }

    const adminMutationMatch=url.pathname.match(/^\/api\/bank\/admin\/(users|wallets|transactions)\/([^/]+)(?:\/(status|profile|account-tier|access-controls|controls|date))?$/);
    if(adminMutationMatch && request.method==="PATCH"){
      const claims=await verifyClerkSession(request,env);
      if(!claims?.sub)return json({error:"UNAUTHENTICATED"},401);
      let authorization;
      try{authorization=await getAdminAuthorization(claims.sub,env)}catch{return json({error:"ADMIN_IDENTITY_VERIFICATION_UNAVAILABLE"},503);}
      if(!authorization)return json({error:"ADMIN_ACCESS_DENIED"},403);
      const [,resource,rawId,matchedOperation]=adminMutationMatch;
      const operation=resource==="wallets"&&!matchedOperation?"controls":matchedOperation;
      const action=resource==="users"?(operation==="status"?"customer_status":operation==="profile"?"customer_profile":operation==="account-tier"?"customer_tier":null)
        :resource==="wallets"&&(operation==="controls"||operation==="access-controls")?"wallet_controls"
        :resource==="transactions"&&operation==="status"?"transaction_status"
        :resource==="transactions"&&operation==="date"?"transaction_date":null;
      if(!action)return json({error:"ADMIN_ROUTE_NOT_FOUND"},404);
      const permission=resource==="users"?"admin:customers:write":resource==="wallets"?"admin:accounts:write":"admin:transactions:write";
      if(!adminHasPermission(authorization,permission))return json({error:"ADMIN_PERMISSION_DENIED"},403);
      let target:string;
      try{target=decodeURIComponent(rawId)}catch{return json({error:"INVALID_ADMIN_TARGET_ID"},400);}
      if(!target||target.length>128||target.includes("/")||((resource==="wallets"||resource==="transactions")&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(target)))return json({error:"INVALID_ADMIN_TARGET_ID"},400);
      if(action==="customer_status"&&target===claims.sub)return json({error:"ADMIN_CANNOT_CHANGE_OWN_STATUS"},400);
      let body:Record<string,unknown>;
      try{body=await request.json() as Record<string,unknown>}catch{return json({error:"INVALID_JSON"},400);}
      const allowed:Record<string,string[]>={
        customer_status:["accountStatus","reason","transactionPin"],
        customer_profile:["firstName","lastName","address","phone","country","cityOfOrigin","dateOfBirth","occupation","reason","transactionPin"],
        customer_tier:["adminAccountTier","reason","transactionPin"],
        wallet_controls:["status","transfersEnabled","depositsEnabled","withdrawalsEnabled","reason","transactionPin"],
        transaction_status:["status","adminNotes","reason","transactionPin"],
        transaction_date:["transactionDate","adminNotes","reason","transactionPin"],
      };
      if(!Object.keys(body).length||Object.keys(body).some(k=>!allowed[action].includes(k))||
        typeof body.reason!=="string"||body.reason.trim().length<10||body.reason.trim().length>500||
        typeof body.transactionPin!=="string"||!/^\d{6}$/.test(body.transactionPin))return json({error:"INVALID_ADMIN_MUTATION"},400);
      const validateText=(key:string,max:number)=>body[key]===undefined||(body[key]===null)||(typeof body[key]==="string"&&body[key].length<=max);
      if(action==="customer_status"&&!["active","restricted","suspended"].includes(String(body.accountStatus)))return json({error:"INVALID_ACCOUNT_STATUS"},400);
      if(action==="customer_tier"&&(body.adminAccountTier===undefined||(body.adminAccountTier!==null&&!["standard","silver","gold","bronze"].includes(String(body.adminAccountTier)))))return json({error:"INVALID_ACCOUNT_TIER"},400);
      if(action==="wallet_controls"&&body.status!==undefined&&!["active","restricted","closed"].includes(String(body.status)))return json({error:"INVALID_WALLET_STATUS"},400);
      if(action==="wallet_controls"&&["transfersEnabled","depositsEnabled","withdrawalsEnabled"].some(k=>body[k]!==undefined&&typeof body[k]!=="boolean"))return json({error:"INVALID_WALLET_CONTROLS"},400);
      if(action==="customer_profile"&&["firstName","lastName","address","phone","country","cityOfOrigin","dateOfBirth","occupation"].some(k=>!validateText(k,k==="address"?500:160)))return json({error:"INVALID_PROFILE_FIELDS"},400);
      if(action==="customer_profile"&&typeof body.address==="string"&&/[\u0000-\u001f\u007f-\u009f]/u.test(body.address))return json({error:"INVALID_PROFILE_ADDRESS"},400);
      if(action==="customer_profile"&&typeof body.dateOfBirth==="string"&&body.dateOfBirth!==""&&!/^\d{4}-\d{2}-\d{2}$/.test(body.dateOfBirth))return json({error:"INVALID_DATE_OF_BIRTH"},400);
      if(action==="transaction_status"&&!["pending","completed","failed","rejected","reversed"].includes(String(body.status)))return json({error:"INVALID_TRANSACTION_STATUS"},400);
      if(["transaction_status","transaction_date"].includes(action)&&!validateText("adminNotes",1000))return json({error:"INVALID_TRANSACTION_NOTES"},400);
      if(action==="transaction_date"&&body.transactionDate!==null&&body.transactionDate!==""&&typeof body.transactionDate==="string"){
        const dt=new Date(body.transactionDate+"T00:00:00Z");
        if(!/^\d{4}-\d{2}-\d{2}$/.test(body.transactionDate)||Number.isNaN(dt.getTime())||dt.toISOString().slice(0,10)!==body.transactionDate)return json({error:"INVALID_TRANSACTION_DATE"},400);
      }else if(action==="transaction_date"&&body.transactionDate!==undefined&&body.transactionDate!==null&&body.transactionDate!=="")return json({error:"INVALID_TRANSACTION_DATE"},400);
      const pin=await verifyAdminActorTransactionPin(env,claims.sub,body.transactionPin);
      if(pin==="locked")return json({error:"PIN_LOCKED"},429);
      if(pin==="invalid")return json({error:"TRANSACTION_PIN_INCORRECT"},403);
      if(pin!=="valid")return json({error:"ADMIN_TRANSACTION_PIN_NOT_CONFIGURED"},409);
      const payload:Record<string,unknown>={reason:body.reason.trim()};
      for(const key of allowed[action])if(!["reason","transactionPin"].includes(key)&&body[key]!==undefined)payload[key]=body[key];
      if(action==="transaction_status"||action==="transaction_date")payload.targetUserId=claims.sub;
      if(!env.DB)return json({error:"DATABASE_UNAVAILABLE"},503);
      const db=new Client({connectionString:env.DB.connectionString,connectionTimeoutMillis:5000,query_timeout:12000});
      let tx=false;
      try{
        await db.connect();await db.query("BEGIN");tx=true;await db.query("SET LOCAL ROLE dutstar_admin_write");
        const result=await db.query<{payload:unknown}>("SELECT private.dutstar_admin_customer_wallet_transaction_mutation_v1($1,$2,$3,$4::jsonb) payload",[action,claims.sub,target,JSON.stringify(payload)]);
        await db.query("COMMIT");tx=false;return json(result.rows[0]?.payload??{updated:true});
      }catch(error){
        if(tx)try{await db.query("ROLLBACK")}catch{}
        const code=typeof error==="object"&&error!==null&&"code"in error?String((error as {code?:unknown}).code):"";
        if(code==="P0002")return json({error:"ADMIN_TARGET_NOT_FOUND"},404);
        if(code==="22023"||code==="22007")return json({error:"INVALID_ADMIN_MUTATION"},400);
        if(code==="42501")return json({error:"ADMIN_MUTATION_NOT_ALLOWED"},403);
        if(code==="55000")return json({error:"POSTED_TRANSACTION_HISTORY_IMMUTABLE"},409);
        return json({error:"ADMIN_MUTATION_UNAVAILABLE"},503);
      }finally{try{await db.end()}catch{}}
    }

    if (url.pathname.startsWith("/api/")) {
      return json({
        error: "BANKING_API_NOT_READY",
        message: "This banking operation is not enabled on the Cloudflare API yet.",
      }, 503);
    }

    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(request);
      if (response.status !== 404) return response;
    }
    return json({ error: "NOT_FOUND" }, 404);
  },
} satisfies ExportedHandler<Env>;