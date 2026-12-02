import { randomInt, randomUUID } from "node:crypto";
import { clerkClient } from "@clerk/express";
import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  bankCurrencyEnum,
  bankLedgerEntriesTable,
  bankRestrictionsTable,
  bankSandboxRequestsTable,
  bankTransactionsTable,
  bankUsersTable,
  bankWalletsTable,
  db,
} from "@workspace/db";
import {
  getVaultAccessSource,
  hasActiveVaultAccess,
  hasActiveVaultSubscription,
} from "./bank-vault";

type RestrictionExecutor = Pick<typeof db, "select">;

export type RestrictedBankOperation =
  | "deposit"
  | "withdrawal"
  | "outgoing_transfer"
  | "admin_credit"
  | "admin_debit";

export function bankRestrictionTypeError(
  types: ReadonlySet<string>,
  operation: RestrictedBankOperation,
  bypassOutgoingTransferRestriction = false,
): string | null {
  if (
    types.has("suspend_user") ||
    types.has("under_review") ||
    types.has("read_only")
  ) {
    return "This account is restricted from financial operations.";
  }
  if (
    types.has("restrict_outgoing_transfers") &&
    operation === "outgoing_transfer" &&
    !bypassOutgoingTransferRestriction
  ) {
    return "Outgoing transfers are restricted for this account.";
  }
  if (
    types.has("restrict_withdrawals") &&
    (operation === "withdrawal" || operation === "admin_debit")
  ) {
    return "Withdrawals are restricted for this account.";
  }
  if (
    types.has("restrict_deposits") &&
    (operation === "deposit" || operation === "admin_credit")
  ) {
    return "Deposits are restricted for this account.";
  }
  if (
    types.has("freeze_wallet") &&
    (operation === "withdrawal" ||
      operation === "outgoing_transfer" ||
      operation === "admin_debit")
  ) {
    return "This wallet is frozen and cannot send funds.";
  }
  return null;
}

export function isOutgoingTransferEnabled(
  transfersEnabled: boolean,
  transferAccessGranted: boolean,
): boolean {
  return transfersEnabled || transferAccessGranted;
}

/**
 * Locks the member row before checking restrictions. Restriction creation and
 * removal take the same lock, so the rule cannot change between validation
 * and a ledger mutation in the surrounding transaction.
 */
export async function bankOperationRestrictionError(
  executor: RestrictionExecutor,
  input: {
    userId: string;
    walletId?: string | null;
    operation: RestrictedBankOperation;
    bypassOutgoingTransferRestriction?: boolean;
  },
): Promise<string | null> {
  const [user] = await executor
    .select({
        id: bankUsersTable.id,
      accountStatus: bankUsersTable.accountStatus,
      vaultSubscriptionStatus: bankUsersTable.vaultSubscriptionStatus,
      vaultSubscriptionExpiresAt: bankUsersTable.vaultSubscriptionExpiresAt,
    })
    .from(bankUsersTable)
    .where(eq(bankUsersTable.id, input.userId))
    .for("update");
  if (!user) return "The customer account is unavailable.";
  if (user.accountStatus !== "active") {
    return "This account is currently restricted from financial operations.";
  }
  if (
    (input.operation === "deposit" || input.operation === "withdrawal") &&
    !(await hasActiveVaultAccess(user, executor))
  ) {
    return "Active Private Vault access is required for deposits or withdrawals.";
  }

  const now = new Date();
  const walletScope = input.walletId
    ? or(
        isNull(bankRestrictionsTable.walletId),
        eq(bankRestrictionsTable.walletId, input.walletId),
      )
    : isNull(bankRestrictionsTable.walletId);
  const restrictions = await executor
    .select({ type: bankRestrictionsTable.type })
    .from(bankRestrictionsTable)
    .where(
      and(
        eq(bankRestrictionsTable.userId, input.userId),
        eq(bankRestrictionsTable.status, "active"),
        lte(bankRestrictionsTable.effectiveAt, now),
        or(
          isNull(bankRestrictionsTable.expiresAt),
          gt(bankRestrictionsTable.expiresAt, now),
        ),
        walletScope,
      ),
    )
    .for("update");

  const types = new Set(restrictions.map((restriction) => restriction.type));
  return bankRestrictionTypeError(
    types,
    input.operation,
    input.operation === "outgoing_transfer" &&
      input.bypassOutgoingTransferRestriction === true,
  );
}

export async function getBankOperationEligibility(
  userId: string,
  accountStatus: "active" | "restricted" | "suspended",
): Promise<{
  depositAllowed: boolean;
  withdrawalAllowed: boolean;
  vaultSubscriptionActive: boolean;
  vaultAccessActive: boolean;
  vaultAccessSource: "none" | "paystack_subscription" | "admin_grant";
}> {
  const now = new Date();
  const [subscription, restrictions] = await Promise.all([
    db
      .select({
        id: bankUsersTable.id,
        status: bankUsersTable.vaultSubscriptionStatus,
        expiresAt: bankUsersTable.vaultSubscriptionExpiresAt,
      })
      .from(bankUsersTable)
      .where(eq(bankUsersTable.id, userId))
      .limit(1),
    db
      .select({ type: bankRestrictionsTable.type })
      .from(bankRestrictionsTable)
      .where(
        and(
          eq(bankRestrictionsTable.userId, userId),
          eq(bankRestrictionsTable.status, "active"),
          isNull(bankRestrictionsTable.walletId),
          lte(bankRestrictionsTable.effectiveAt, now),
          or(
            isNull(bankRestrictionsTable.expiresAt),
            gt(bankRestrictionsTable.expiresAt, now),
          ),
        ),
      ),
  ]);
  const types = new Set(restrictions.map((restriction) => restriction.type));
  const user = {
    id: userId,
    vaultSubscriptionStatus: subscription[0]?.status ?? "inactive",
    vaultSubscriptionExpiresAt: subscription[0]?.expiresAt ?? null,
  };
  const subscriptionActive = hasActiveVaultSubscription(user, now);
  const vaultAccessSource = await getVaultAccessSource(user, db, now);
  const vaultAccessActive = vaultAccessSource !== "none";
  const commonRestriction =
    accountStatus !== "active" ||
    types.has("suspend_user") ||
    types.has("under_review") ||
    types.has("read_only");

  return {
    vaultSubscriptionActive: subscriptionActive,
    vaultAccessActive,
    vaultAccessSource,
    depositAllowed:
      accountStatus === "active" &&
      vaultAccessActive &&
      !commonRestriction &&
      !types.has("restrict_deposits"),
    withdrawalAllowed:
      accountStatus === "active" &&
      vaultAccessActive &&
      !commonRestriction &&
      !types.has("restrict_withdrawals") &&
      !types.has("freeze_wallet"),
  };
}

export const currencies = ["USD", "EUR", "GBP", "CAD"] as const;
export type BankCurrency = (typeof bankCurrencyEnum.enumValues)[number];

const customerIdAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export function generateCustomerId(): string {
  // New customer IDs are DUTSTAR-branded and remain seven characters so the
  // existing customer_id column and historical identifiers stay compatible.
  return `DUT${Array.from(
    { length: 4 },
    () => customerIdAlphabet.charAt(randomInt(customerIdAlphabet.length)),
  ).join("")}`;
}

async function ensureCustomerIdForUser(userId: string) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const [updated] = await db
        .update(bankUsersTable)
        .set({ customerId: generateCustomerId(), updatedAt: new Date() })
        .where(and(eq(bankUsersTable.id, userId), isNull(bankUsersTable.customerId)))
        .returning();
      if (updated) return updated;
    } catch (error) {
      const uniqueConflict =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "23505";
      if (!uniqueConflict) throw error;
    }

    const [current] = await db
      .select()
      .from(bankUsersTable)
      .where(eq(bankUsersTable.id, userId))
      .limit(1);
    if (!current) {
      throw new Error("Could not resolve the Globus account for this user.");
    }
    if (current.customerId) return current;
  }

  throw new Error("Could not allocate a unique Globus Customer ID.");
}

export async function backfillCustomerIds(): Promise<void> {
  const missing = await db
    .select({ id: bankUsersTable.id })
    .from(bankUsersTable)
    .where(isNull(bankUsersTable.customerId));

  for (const user of missing) {
    let assigned = false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await db
          .update(bankUsersTable)
          .set({ customerId: generateCustomerId(), updatedAt: new Date() })
          .where(
            and(
              eq(bankUsersTable.id, user.id),
              isNull(bankUsersTable.customerId),
            ),
          );
        assigned = true;
        break;
      } catch (error) {
        const uniqueConflict =
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "23505";
        if (!uniqueConflict) throw error;
      }
    }
    if (!assigned) {
      throw new Error("Could not allocate a unique Globus Customer ID.");
    }
  }
}

export function parseAmountToMinor(amount: string, maxWholeDigits = 12): bigint {
  const match = new RegExp(`^(\\d{1,${maxWholeDigits}})(?:\\.(\\d{1,2}))?$`).exec(
    amount,
  );
  if (!match) {
    throw new Error("Enter a valid amount with up to two decimal places.");
  }

  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? "").padEnd(2, "0"));
  return whole * 100n + fraction;
}

export function currencyMinorDigits(currency: string): number {
  return new Intl.NumberFormat("en", { style: "currency", currency })
    .resolvedOptions().maximumFractionDigits ?? 2;
}

export function formatMinorAmount(amountMinor: bigint, currency?: string): string {
  const digits = currency ? currencyMinorDigits(currency) : 2;
  const scale = 10n ** BigInt(digits);
  const negative = amountMinor < 0n;
  const absolute = negative ? -amountMinor : amountMinor;
  const whole = absolute / scale;
  const fraction = (absolute % scale).toString().padStart(digits, "0");
  return `${negative ? "-" : ""}${whole}${digits ? `.${fraction}` : ""}`;
}

export function convertMinorAmount(
  amountMinor: bigint,
  rate: string,
  destinationCurrency?: string,
): bigint {
  const match = /^(\d{1,12})(?:\.(\d{1,10}))?$/.exec(rate);
  if (!match) {
    throw new Error("The configured conversion rate is invalid.");
  }
  const scale = 10n ** 10n;
  const rateScaled =
    BigInt(match[1]) * scale + BigInt((match[2] ?? "").padEnd(10, "0"));
  if (rateScaled <= 0n) {
    throw new Error("The configured conversion rate must be greater than zero.");
  }
  const targetScale = 10n ** BigInt(destinationCurrency ? currencyMinorDigits(destinationCurrency) : 2);
  const divisor = scale * 100n;
  const converted = (amountMinor * rateScaled * targetScale + divisor / 2n) / divisor;
  if (converted > 9_223_372_036_854_775_807n) {
    throw new Error("The converted amount is above the supported limit.");
  }
  return converted;
}

/** Compare rates without floating-point precision loss, ignoring decimal padding. */
export function conversionRatesMatch(left: string, right: string): boolean {
  const canonical = (rate: string) => {
    const match = /^(\d{1,12})(?:\.(\d{1,10}))?$/.exec(rate);
    return match
      ? BigInt(match[1]) * 10n ** 10n + BigInt((match[2] ?? "").padEnd(10, "0"))
      : null;
  };
  const a = canonical(left);
  return a !== null && a === canonical(right);
}

export function createReference(): string {
  return `GBS-${randomUUID().replaceAll("-", "").slice(0, 14).toUpperCase()}`;
}

export async function ensureBankUser(
  clerkUserId: string,
  loadClerkIdentity: ClerkIdentityLoader = (userId) =>
    clerkClient.users.getUser(userId),
) {
  const [existing] = await db
    .select()
    .from(bankUsersTable)
    .where(eq(bankUsersTable.id, clerkUserId))
    .limit(1);

  if (existing) {
    return existing.customerId
      ? existing
      : ensureCustomerIdForUser(existing.id);
  }

  const identity = await loadClerkIdentity(clerkUserId);
  const primaryEmailRecord = identity.emailAddresses.find(
    (email) => email.id === identity.primaryEmailAddressId,
  );
  const primaryEmail = primaryEmailRecord?.emailAddress;

  if (!primaryEmail || primaryEmailRecord?.verification?.status !== "verified") {
    throw new Error("A verified email address is required for a Globus account.");
  }

  const resolvedUser = await db.transaction(async (tx) => {
    const [existingByEmail] = await tx
      .select()
      .from(bankUsersTable)
      .where(sql`lower(${bankUsersTable.email}) = ${primaryEmail.toLowerCase()}`)
      .limit(1);

    if (existingByEmail) {
      await tx
        .insert(bankWalletsTable)
        .values(
          currencies.map((currency) => ({
            userId: existingByEmail.id,
            currency,
          })),
        )
        .onConflictDoNothing();
      return existingByEmail;
    }

    const [user] = await tx
      .insert(bankUsersTable)
      .values({
        id: clerkUserId,
        email: primaryEmail,
        customerId: generateCustomerId(),
      })
      .onConflictDoNothing()
      .returning();

    // Another sign-in can create the same verified email concurrently. Reuse
    // that canonical row instead of attempting a second profile or balance.
    const [resolvedUser] = user
      ? [user]
      : await tx
          .select()
          .from(bankUsersTable)
          .where(sql`lower(${bankUsersTable.email}) = ${primaryEmail.toLowerCase()}`)
          .limit(1);
    if (!resolvedUser) {
      throw new Error("Could not resolve the Globus account for this email.");
    }

    if (!user) {
      await tx
        .insert(bankWalletsTable)
        .values(
          currencies.map((currency) => ({
            userId: resolvedUser.id,
            currency,
          })),
        )
        .onConflictDoNothing();
      return resolvedUser;
    }

    await tx
      .insert(bankWalletsTable)
      .values(
        currencies.map((currency) => ({
          userId: resolvedUser.id,
          currency,
        })),
      )
      .onConflictDoNothing();

    return resolvedUser;
  });

  return resolvedUser.customerId
    ? resolvedUser
    : ensureCustomerIdForUser(resolvedUser.id);
}

export async function getWalletsForUser(userId: string) {
  const wallets = await db
    .select()
    .from(bankWalletsTable)
    .where(eq(bankWalletsTable.userId, userId))
    .orderBy(bankWalletsTable.currency);

  const walletIds = wallets.map((wallet) => wallet.id);
  const now = new Date();
  const activeFreezeRestrictions =
    walletIds.length === 0
      ? []
      : await db
          .select({ walletId: bankRestrictionsTable.walletId })
          .from(bankRestrictionsTable)
          .where(
            and(
              eq(bankRestrictionsTable.userId, userId),
              eq(bankRestrictionsTable.type, "freeze_wallet"),
              eq(bankRestrictionsTable.status, "active"),
              lte(bankRestrictionsTable.effectiveAt, now),
              or(
                isNull(bankRestrictionsTable.expiresAt),
                gt(bankRestrictionsTable.expiresAt, now),
              ),
            ),
          );
  const frozenWalletIds = new Set(
    activeFreezeRestrictions.flatMap((restriction) =>
      restriction.walletId ? [restriction.walletId] : [],
    ),
  );
  const balances =
    walletIds.length === 0
      ? []
      : await db
          .select({
            walletId: bankLedgerEntriesTable.walletId,
            balance: sql<string>`coalesce(sum(case when ${bankLedgerEntriesTable.side} = 'credit' then ${bankLedgerEntriesTable.amountMinor} else -${bankLedgerEntriesTable.amountMinor} end), 0)::text`,
          })
          .from(bankLedgerEntriesTable)
          .where(inArray(bankLedgerEntriesTable.walletId, walletIds))
          .groupBy(bankLedgerEntriesTable.walletId);

  const balanceByWallet = new Map(
    balances.map((balance) => [balance.walletId, BigInt(balance.balance)]),
  );
  const activeRequestStatuses = ["pending_review", "pending_provider_setup"];
  const [pendingDeposits, pendingWithdrawals] =
    walletIds.length === 0
      ? [[], []]
      : await Promise.all([
          db
            .select({
              walletId: bankTransactionsTable.toWalletId,
              amountMinor: sql<string>`coalesce(sum(${bankSandboxRequestsTable.amountMinor}), 0)::text`,
            })
            .from(bankSandboxRequestsTable)
            .innerJoin(
              bankTransactionsTable,
              eq(bankSandboxRequestsTable.transactionId, bankTransactionsTable.id),
            )
            .where(
              and(
                eq(bankSandboxRequestsTable.userId, userId),
                eq(bankSandboxRequestsTable.type, "deposit"),
                inArray(bankSandboxRequestsTable.status, activeRequestStatuses),
                inArray(bankTransactionsTable.toWalletId, walletIds),
              ),
            )
            .groupBy(bankTransactionsTable.toWalletId),
          db
            .select({
              walletId: bankTransactionsTable.fromWalletId,
              amountMinor: sql<string>`coalesce(sum(${bankSandboxRequestsTable.amountMinor}), 0)::text`,
            })
            .from(bankSandboxRequestsTable)
            .innerJoin(
              bankTransactionsTable,
              eq(bankSandboxRequestsTable.transactionId, bankTransactionsTable.id),
            )
            .where(
              and(
                eq(bankSandboxRequestsTable.userId, userId),
                eq(bankSandboxRequestsTable.type, "withdrawal"),
                inArray(bankSandboxRequestsTable.status, activeRequestStatuses),
                inArray(bankTransactionsTable.fromWalletId, walletIds),
              ),
            )
            .groupBy(bankTransactionsTable.fromWalletId),
        ]);
  const pendingByWallet = new Map(
    pendingDeposits.map((request) => [
      request.walletId,
      BigInt(request.amountMinor),
    ]),
  );
  const reservedByWallet = new Map(
    pendingWithdrawals.map((request) => [
      request.walletId,
      BigInt(request.amountMinor),
    ]),
  );

  return wallets
    .filter((wallet) => {
      if ((currencies as readonly string[]).includes(wallet.currency)) return true;
      return (
        (balanceByWallet.get(wallet.id) ?? 0n) !== 0n ||
        (pendingByWallet.get(wallet.id) ?? 0n) !== 0n ||
        (reservedByWallet.get(wallet.id) ?? 0n) !== 0n
      );
    })
    .map((wallet) => ({
    id: wallet.id,
    currency: wallet.currency as BankCurrency,
    available: formatMinorAmount(
      (balanceByWallet.get(wallet.id) ?? 0n) -
        (reservedByWallet.get(wallet.id) ?? 0n),
    ),
    pending: formatMinorAmount(pendingByWallet.get(wallet.id) ?? 0n),
    reserved: formatMinorAmount(reservedByWallet.get(wallet.id) ?? 0n),
    status:
      wallet.status === "restricted" || frozenWalletIds.has(wallet.id)
        ? "restricted"
        : "active",
    }));
}

export async function getEffectiveBankAccountStatus(
  userId: string,
  storedStatus: "active" | "restricted" | "suspended",
) {
  const now = new Date();
  const restrictions = await db
    .select({ type: bankRestrictionsTable.type })
    .from(bankRestrictionsTable)
    .where(
      and(
        eq(bankRestrictionsTable.userId, userId),
        eq(bankRestrictionsTable.status, "active"),
        lte(bankRestrictionsTable.effectiveAt, now),
        or(
          isNull(bankRestrictionsTable.expiresAt),
          gt(bankRestrictionsTable.expiresAt, now),
        ),
      ),
    );
  if (
    storedStatus === "suspended" ||
    restrictions.some((restriction) => restriction.type === "suspend_user")
  ) {
    return "suspended" as const;
  }
  if (storedStatus === "restricted" || restrictions.length > 0) {
    return "restricted" as const;
  }
  return "active" as const;
}

export function toBankTransaction(
  transaction: typeof bankTransactionsTable.$inferSelect,
  viewerUserId: string,
) {
  let type:
    | "simulation_credit"
    | "admin_funding"
    | "admin_debit"
    | "admin_adjustment"
    | "reversal"
    | "transfer_in"
    | "transfer_out"
    | "external_transfer"
    | "external_transfer_in"
    | "deposit_request"
    | "withdrawal_request"
    | "exchange_request";

  if (transaction.type === "transfer") {
    type = transaction.toUserId === viewerUserId ? "transfer_in" : "transfer_out";
  } else if (
    transaction.type === "admin_funding" &&
    transaction.fromUserId === viewerUserId
  ) {
    type = "admin_debit";
  } else if (transaction.type === "sandbox_credit") {
    type = "simulation_credit";
  } else {
    type = transaction.type;
  }

  const isInternationalRequest =
    transaction.type === "external_transfer" &&
    transaction.counterparty?.includes("****") === true &&
    /^(local routing|international wire|international transfer request)/i.test(
      transaction.description,
    );
  const isLegacyExternalEntry =
    (transaction.type === "external_transfer" && !isInternationalRequest) ||
    transaction.type === "external_transfer_in";
  const description = isLegacyExternalEntry
    ? "Prior internal ledger entry"
    : transaction.type === "sandbox_credit"
      ? "Opening ledger balance"
      : transaction.description === "Sandbox transfer"
        ? "Member ledger transfer"
        : transaction.description.replace(
            /\b(simulated|simulation|sandbox)\b/gi,
            "internal ledger",
          );

  return {
    id: transaction.id,
    reference: transaction.reference,
    type,
    status: transaction.status,
    receiptTemplate: transaction.receiptTemplate,
    currency: transaction.currency as BankCurrency,
    amount: formatMinorAmount(transaction.amountMinor),
    fee: formatMinorAmount(transaction.feeMinor),
    counterparty:
      isLegacyExternalEntry
        ? "Internal ledger"
        : transaction.type === "transfer" && transaction.toUserId === viewerUserId
        ? "Globus member"
        : transaction.counterparty &&
          /^(globus )?(sandbox|simulation) ledger$/i.test(transaction.counterparty)
        ? "Internal ledger"
        : transaction.counterparty,
    description,
    mode: "internal_ledger" as const,
    transactionDate: transaction.transactionDate,
    createdAt: transaction.createdAt.toISOString(),
  };
}

export async function getRecentTransactions(userId: string, limit = 10) {
  const rows = await db
    .select()
    .from(bankTransactionsTable)
    .where(
      or(
        eq(bankTransactionsTable.fromUserId, userId),
        eq(bankTransactionsTable.toUserId, userId),
      ),
    )
    .orderBy(desc(bankTransactionsTable.createdAt))
    .limit(limit);

  return rows.map((transaction) => toBankTransaction(transaction, userId));
}

export async function getTransactionByIdempotencyKey(idempotencyKey: string) {
  const [transaction] = await db
    .select()
    .from(bankTransactionsTable)
    .where(eq(bankTransactionsTable.idempotencyKey, idempotencyKey))
    .limit(1);

  return transaction;
}

export async function balanceForWallet(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  walletId: string,
): Promise<bigint> {
  const [result] = await tx
    .select({
      balance: sql<string>`coalesce(sum(case when ${bankLedgerEntriesTable.side} = 'credit' then ${bankLedgerEntriesTable.amountMinor} else -${bankLedgerEntriesTable.amountMinor} end), 0)::text`,
    })
    .from(bankLedgerEntriesTable)
    .where(eq(bankLedgerEntriesTable.walletId, walletId));

  return BigInt(result.balance);
}

export async function reservedForWallet(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  walletId: string,
): Promise<bigint> {
  const [result] = await tx
    .select({
      amount: sql<string>`coalesce(sum(${bankSandboxRequestsTable.amountMinor}), 0)::text`,
    })
    .from(bankSandboxRequestsTable)
    .innerJoin(
      bankTransactionsTable,
      eq(bankSandboxRequestsTable.transactionId, bankTransactionsTable.id),
    )
    .where(
      and(
        eq(bankSandboxRequestsTable.type, "withdrawal"),
        inArray(bankSandboxRequestsTable.status, [
          "pending_review",
          "pending_provider_setup",
        ]),
        eq(bankTransactionsTable.fromWalletId, walletId),
      ),
    );
  const [pendingAdminDebit] = await tx
    .select({
      amount: sql<string>`coalesce(sum(${bankTransactionsTable.amountMinor}), 0)::text`,
    })
    .from(bankTransactionsTable)
    .where(
      and(
        inArray(bankTransactionsTable.type, ["admin_funding", "admin_adjustment"]),
        eq(bankTransactionsTable.status, "pending"),
        eq(bankTransactionsTable.fromWalletId, walletId),
      ),
    );
  return BigInt(result.amount) + BigInt(pendingAdminDebit?.amount ?? "0");
}

export async function userWallet(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userId: string,
  currency: (typeof bankCurrencyEnum.enumValues)[number],
) {
  const [wallet] = await tx
    .select()
    .from(bankWalletsTable)
    .where(
      and(
        eq(bankWalletsTable.userId, userId),
        eq(bankWalletsTable.currency, currency),
      ),
    )
    .limit(1);

  return wallet;
}

export async function listUserTransactions(
  userId: string,
  filters: {
    currency?: BankCurrency;
    status?: "completed" | "pending" | "failed" | "rejected" | "reversed";
    search?: string;
    limit: number;
  },
) {
  const clauses = [
    or(
      eq(bankTransactionsTable.fromUserId, userId),
      eq(bankTransactionsTable.toUserId, userId),
    ),
  ];

  if (filters.currency) {
    clauses.push(eq(bankTransactionsTable.currency, filters.currency));
  }
  if (filters.status) {
    clauses.push(eq(bankTransactionsTable.status, filters.status));
  }
  if (filters.search) {
    const needle = `%${filters.search}%`;
    clauses.push(
      or(
        sql`${bankTransactionsTable.reference} ilike ${needle}`,
        sql`${bankTransactionsTable.counterparty} ilike ${needle}`,
        sql`${bankTransactionsTable.description} ilike ${needle}`,
      ),
    );
  }

  const rows = await db
    .select()
    .from(bankTransactionsTable)
    .where(and(...clauses))
    .orderBy(desc(bankTransactionsTable.createdAt))
    .limit(filters.limit);

  return rows.map((transaction) => toBankTransaction(transaction, userId));
}

export type ClerkIdentityLoader = (
  clerkUserId: string,
) => ReturnType<typeof clerkClient.users.getUser>;
