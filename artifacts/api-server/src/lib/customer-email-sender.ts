export const CUSTOMER_EMAIL_SENDER_DOMAIN = process.env.DUTSTAR_CUSTOMER_EMAIL_SENDER_DOMAIN?.trim().toLowerCase() || "globus.website";
export const CUSTOMER_EMAIL_SENDER_DISPLAY_NAME = "DUTSTAR BANK";

const RESERVED_LOCAL_PARTS = new Set([
  "abuse",
  "admin",
  "alerts",
  "billing",
  "contact",
  "globus",
  "globusbank",
  "dutstar",
  "dutstarbank",
  "help",
  "mailer-daemon",
  "no-reply",
  "noreply",
  "notifications",
  "postmaster",
  "privacy",
  "root",
  "security",
  "service",
  "support",
  "webmaster",
]);

export function normalizeCustomerEmailSenderLocalPart(
  value: string | null | undefined,
): { valid: true; value: string | null } | { valid: false; value: null } {
  if (value == null || value.trim() === "") return { valid: true, value: null };
  const normalized = value.trim().toLowerCase();
  if (
    normalized.length > 64 ||
    !/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(normalized) ||
    normalized.includes("..") ||
    RESERVED_LOCAL_PARTS.has(normalized)
  ) {
    return { valid: false, value: null };
  }
  return { valid: true, value: normalized };
}

export function customerEmailSenderAddress(localPart: string | null): string | null {
  const normalized = normalizeCustomerEmailSenderLocalPart(localPart);
  if (!normalized.valid || !normalized.value) return null;
  return `${normalized.value}@${CUSTOMER_EMAIL_SENDER_DOMAIN}`;
}

export function normalizeCustomerEmailSenderDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length >= 1 &&
    normalized.length <= 80 &&
    !/[\u0000-\u001f\u007f-\u009f<>]/u.test(normalized)
    ? normalized
    : null;
}

export function customerEmailSenderHeader(
  localPart: string | null,
  displayName: string = CUSTOMER_EMAIL_SENDER_DISPLAY_NAME,
): string | null {
  const address = customerEmailSenderAddress(localPart);
  const normalizedName =
    normalizeCustomerEmailSenderDisplayName(displayName) ??
    CUSTOMER_EMAIL_SENDER_DISPLAY_NAME;
  const quotedName = normalizedName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return address ? `"${quotedName}" <${address}>` : null;
}
