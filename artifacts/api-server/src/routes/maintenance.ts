import { Router, type IRouter } from "express";
import { timingSafeEqual } from "node:crypto";
import { expireVaultSubscriptions } from "../lib/bank-vault";
import { logger } from "../lib/logger";
import { sendVaultExpiryReminders } from "../lib/vault-expiry-reminders";

const router: IRouter = Router();

/**
 * Called only by the Cloudflare scheduled Worker. The secret is compared in
 * constant time and is never returned or logged.
 */
router.post("/internal/maintenance", async (req, res) => {
  const expected = process.env.DUTSTAR_MAINTENANCE_SECRET ?? "";
  const provided = req.get("x-dutstar-maintenance-secret") ?? "";
  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");

  if (
    !expected ||
    expectedBytes.length !== providedBytes.length ||
    !timingSafeEqual(expectedBytes, providedBytes)
  ) {
    res.status(401).json({ error: "Unauthorized maintenance request." });
    return;
  }

  try {
    const expiredSubscriptions = await expireVaultSubscriptions();
    const reminders = await sendVaultExpiryReminders();
    res.json({
      ok: true,
      expiredSubscriptions,
      remindersSent: reminders.sent,
      remindersFailed: reminders.failed,
    });
  } catch (error) {
    logger.error({ err: error }, "DUTSTAR scheduled maintenance failed");
    res.status(500).json({ error: "Scheduled maintenance could not be completed." });
  }
});

export default router;
