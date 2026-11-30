import { DurableObject } from "cloudflare:workers";

const API_PORT = 8080;
const CONTAINER_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const STARTUP_TIMEOUT_MS = 45_000;

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  API_CONTAINER: DurableObjectNamespace;
  SUPABASE_DATABASE_URL?: string;
  DATABASE_URL?: string;
  SESSION_SECRET?: string;
  PAYSTACK_WEBHOOK_SECRET?: string;
  GREY_API_SECRET_KEY?: string;
  WEBPUSHR_SITE_KEY?: string;
  WEBPUSHR_REST_API_KEY?: string;
  WEBPUSHR_AUTH_TOKEN?: string;
  LOG_LEVEL?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_PUBLISHABLE_KEY?: string;
  DUTSTAR_ADMIN_EMAILS?: string;
  DUTSTAR_ADMIN_CLERK_IDS?: string;
  DUTSTAR_APP_ORIGIN?: string;
  DUTSTAR_SECURITY_EMAIL_FROM?: string;
  DUTSTAR_MAINTENANCE_SECRET?: string;
  DUTSTAR_CUSTOMER_EMAIL_SENDER_DOMAIN?: string;
  BANK_DETAILS_ENCRYPTION_KEY?: string;
  RESEND_API_KEY?: string;
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_VAULT_RECURRING_ENABLED?: string;
}

export class DutstarApiContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(() =>
        ctx.container!.setInactivityTimeout(CONTAINER_IDLE_TIMEOUT_MS),
      );
      this.observeExit();
    }
  }

  async fetch(request: Request): Promise<Response> {
    const databaseUrl = this.env.SUPABASE_DATABASE_URL?.trim() || this.env.DATABASE_URL?.trim();

    if (!databaseUrl || !this.env.CLERK_SECRET_KEY || !this.env.CLERK_PUBLISHABLE_KEY) {
      return Response.json(
        { error: "DUTSTAR API configuration is incomplete. Check database and Clerk bindings." },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }

    this.starting ??= this.startAndWaitForPort(databaseUrl).finally(() => {
      this.starting = undefined;
    });
    try {
      await this.starting;
      const url = new URL(request.url);
      const forwarded = new URL(url);
      forwarded.protocol = "http:";
      forwarded.hostname = "container";
      forwarded.port = String(API_PORT);
      const proxyRequest = new Request(forwarded, request);
      proxyRequest.headers.delete("host");
      proxyRequest.headers.set("x-forwarded-host", url.host);
      proxyRequest.headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
      return await this.ctx.container!.getTcpPort(API_PORT).fetch(proxyRequest);
    } catch (error) {
      console.error("DUTSTAR API container is unavailable", error);
      return Response.json(
        { error: "DUTSTAR services are starting or temporarily unavailable. Please retry shortly." },
        { status: 503, headers: { "cache-control": "no-store", "retry-after": "10" } },
      );
    }
  }

  private async startAndWaitForPort(databaseUrl: string): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("DUTSTAR API container binding is missing.");

    if (!container.running) {
      const adminEmails = this.env.DUTSTAR_ADMIN_EMAILS ?? "";
      const adminIds = this.env.DUTSTAR_ADMIN_CLERK_IDS ?? "";
      container.start({
        image: container.images.base,
        instance: "basic",
        enableInternet: true,
        env: {
          NODE_ENV: "production",
          PORT: String(API_PORT),
          SERVE_WEB_APP: "false",
          DUTSTAR_MANAGED_SCHEDULING: "true",
          DUTSTAR_SKIP_STARTUP_BACKFILL: "true",
          SUPABASE_DATABASE_URL: databaseUrl,
          SESSION_SECRET: this.env.SESSION_SECRET ?? "",
          PAYSTACK_WEBHOOK_SECRET: this.env.PAYSTACK_WEBHOOK_SECRET ?? "",
          GREY_API_SECRET_KEY: this.env.GREY_API_SECRET_KEY ?? "",
          WEBPUSHR_SITE_KEY: this.env.WEBPUSHR_SITE_KEY ?? "",
          WEBPUSHR_REST_API_KEY: this.env.WEBPUSHR_REST_API_KEY ?? "",
          WEBPUSHR_AUTH_TOKEN: this.env.WEBPUSHR_AUTH_TOKEN ?? "",
          LOG_LEVEL: this.env.LOG_LEVEL ?? "info",
          CLERK_SECRET_KEY: this.env.CLERK_SECRET_KEY!,
          CLERK_PUBLISHABLE_KEY: this.env.CLERK_PUBLISHABLE_KEY!,
          DUTSTAR_ADMIN_EMAILS: adminEmails,
          DUTSTAR_ADMIN_CLERK_IDS: adminIds,
          // Keep legacy server variable names mapped during the rebrand so
          // existing integrations remain compatible.
          GLOBUS_ADMIN_EMAILS: adminEmails,
          GLOBUS_ADMIN_CLERK_IDS: adminIds,
          DUTSTAR_APP_ORIGIN: this.env.DUTSTAR_APP_ORIGIN ?? "https://www.bank.dutstar.online",
          GLOBUS_APP_ORIGIN: this.env.DUTSTAR_APP_ORIGIN ?? "https://www.bank.dutstar.online",
          DUTSTAR_SECURITY_EMAIL_FROM: this.env.DUTSTAR_SECURITY_EMAIL_FROM ?? "",
          GLOBUS_SECURITY_EMAIL_FROM: this.env.DUTSTAR_SECURITY_EMAIL_FROM ?? "",
          DUTSTAR_MAINTENANCE_SECRET: this.env.DUTSTAR_MAINTENANCE_SECRET ?? "",
          DUTSTAR_CUSTOMER_EMAIL_SENDER_DOMAIN: this.env.DUTSTAR_CUSTOMER_EMAIL_SENDER_DOMAIN ?? "",
          BANK_DETAILS_ENCRYPTION_KEY: this.env.BANK_DETAILS_ENCRYPTION_KEY ?? "",
          RESEND_API_KEY: this.env.RESEND_API_KEY ?? "",
          PAYSTACK_SECRET_KEY: this.env.PAYSTACK_SECRET_KEY ?? "",
          PAYSTACK_VAULT_RECURRING_ENABLED: this.env.PAYSTACK_VAULT_RECURRING_ENABLED ?? "false",
        },
      });
    }

    await container.setInactivityTimeout(CONTAINER_IDLE_TIMEOUT_MS);
    this.observeExit();

    const port = container.getTcpPort(API_PORT);
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const response = await port.fetch("http://container/api/healthz", {
          signal: AbortSignal.timeout(1_000),
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // The Node process may still be installing dependencies or starting.
      }
      await scheduler.wait(500);
    }
    throw new Error("DUTSTAR API did not become ready before the startup deadline.");
  }

  private observeExit(): void {
    if (this.monitoring || !this.ctx.container) return;
    this.monitoring = this.ctx.container
      .monitor()
      .then(() => console.log("DUTSTAR API container exited"))
      .catch((error: unknown) => console.error("DUTSTAR API container exited with an error", error))
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "DUTSTAR edge" }, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      const api = env.API_CONTAINER.getByName("dutstar-api");
      return api.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const secret = env.DUTSTAR_MAINTENANCE_SECRET;
    if (!secret) {
      console.error("DUTSTAR scheduled maintenance is disabled: maintenance secret is missing.");
      return;
    }
    const api = env.API_CONTAINER.getByName("dutstar-api");
    const request = new Request("https://www.bank.dutstar.online/api/internal/maintenance", {
      method: "POST",
      headers: { "x-dutstar-maintenance-secret": secret },
    });
    ctx.waitUntil(
      api.fetch(request).then(async (response) => {
        if (!response.ok) {
          console.error("DUTSTAR scheduled maintenance returned", response.status);
        } else {
          console.log("DUTSTAR scheduled maintenance completed");
        }
        await response.body?.cancel();
      }).catch((error: unknown) => {
        console.error("DUTSTAR scheduled maintenance request failed", error);
      }),
    );
  },
};
