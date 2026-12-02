import app from "./app";
import { backfillCustomerIds } from "./lib/bank";
import { expireVaultSubscriptions } from "./lib/bank-vault";
import { logger } from "./lib/logger";
import { isPrivateDataEncryptionConfigured } from "./lib/private-data";
import { sendVaultExpiryReminders } from "./lib/vault-expiry-reminders";

const VAULT_EXPIRATION_SWEEP_INTERVAL_MS = 60_000;
const VAULT_EXPIRY_REMINDER_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error("PORT environment variable is required but was not provided.");
}
const port = Number(rawPort);
if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

async function startServer() {
  // A production container must never perform an implicit customer-ID backfill
  // during boot. Existing production records remain unchanged until an
  // explicitly reviewed maintenance operation is run.
  if (process.env.DUTSTAR_SKIP_STARTUP_BACKFILL !== "true") {
    await backfillCustomerIds();
  } else {
    logger.info("Startup customer-ID backfill skipped by DUTSTAR deployment policy");
  }

  app.listen(port, (err) => {
    if (err) {
      logger.error({ err }, "Error listening on port");
      process.exit(1);
    }

    logger.info(
      { privateDataEncryptionConfigured: isPrivateDataEncryptionConfigured() },
      "Private data encryption readiness",
    );
    logger.info({ port }, "DUTSTAR API server listening");

    // Cloudflare Cron invokes the authenticated /api/internal/maintenance
    // endpoint. Do not rely on process timers in a suspendable container.
    if (process.env.DUTSTAR_MANAGED_SCHEDULING === "true") {
      logger.info("Vault expiry and reminder work is managed by Cloudflare Cron");
      return;
    }

    const sweepExpiredVaultSubscriptions = async () => {
      try {
        const expiredCount = await expireVaultSubscriptions();
        if (expiredCount > 0) {
          logger.info(
            { expiredCount },
            "Expired Private Vault subscriptions and revoked their sessions",
          );
        }
      } catch (error) {
        logger.error({ err: error }, "Could not expire Private Vault subscriptions");
      }
    };

    void sweepExpiredVaultSubscriptions();
    const expirationSweep = setInterval(
      () => void sweepExpiredVaultSubscriptions(),
      VAULT_EXPIRATION_SWEEP_INTERVAL_MS,
    );
    expirationSweep.unref();

    if (process.env.NODE_ENV === "production") {
      const sendExpiringVaultReminders = async () => {
        try {
          const result = await sendVaultExpiryReminders();
          if (result.sent > 0 || result.failed > 0) {
            logger.info(result, "Processed Private Vault expiry reminder emails");
          }
        } catch (error) {
          logger.error({ err: error }, "Could not process Private Vault expiry reminders");
        }
      };

      void sendExpiringVaultReminders();
      const reminderSweep = setInterval(
        () => void sendExpiringVaultReminders(),
        VAULT_EXPIRY_REMINDER_SWEEP_INTERVAL_MS,
      );
      reminderSweep.unref();
    } else {
      logger.info("Private Vault expiry reminder emails are disabled outside production");
    }
  });
}

void startServer().catch((error: unknown) => {
  logger.error({ err: error }, "Could not start DUTSTAR API server");
  process.exit(1);
});
