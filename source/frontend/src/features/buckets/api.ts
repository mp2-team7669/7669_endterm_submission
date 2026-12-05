/**
 * Spending buckets, from the app's encrypted database through the Rust commands in
 * src-tauri/src/commands/buckets.rs (schema v13). The only file that calls the bucket commands.
 *
 * A bucket is a label on a transaction this app tracked. It is never passed to prepare, review, sign
 * or broadcast, and nothing here can change a transaction. Spending figures are computed by Rust from
 * the tracked status and the amount Rust itself recorded for the send (never the webview's history
 * JSON): only confirmed, successful sends count, totals are exact wei per token and never summed
 * across tokens. Every reply is checked here before the UI trusts it.
 */
import { native } from "@/lib/backend";

/** One bucket (BucketView in backend/src/platform/bindings.ts). Times are Unix ms. */
export interface Bucket {
  id: string;
  name: string;
  icon: string;
  isDefault: boolean;
  sortOrder: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

/** What the chain did with a transaction (from tracked_transactions). */
export type BucketTxOutcome = "confirmed" | "reverted" | "pending" | "unknown" | "dropped" | "replaced";

/** One transaction filed under a bucket. Amount fields are null when Rust has no record of them. */
export interface BucketTransaction {
  chainId: string;
  network: string;
  txHash: string;
  account: string;
  bucketId: string;
  recipient: string | null;
  /** Exact decimal in `token` units. */
  amount: string | null;
  amountWei: string | null;
  token: string | null;
  status: string;
  outcome: BucketTxOutcome;
  /** Only these are in the spending figures. */
  countsAsSpending: boolean;
  createdAt: number;
  assignedAt: number;
}

export interface TokenTotal {
  token: string;
  totalWei: string;
  total: string;
  transactionCount: number;
}

export interface SpendingSummary {
  chainId: string;
  account: string;
  fromMs: number | null;
  toMs: number | null;
  /** One per token, never summed across tokens. */
  totals: TokenTotal[];
  successfulTransactions: number;
  /** Confirmed and categorised, but Rust has no record of the amount (not in `totals`). */
  unknownAmountTransactions: number;
  activeBuckets: number;
}

export interface CategoryTotal {
  bucketId: string;
  name: string;
  icon: string;
  archived: boolean;
  token: string;
  totalWei: string;
  total: string;
  transactionCount: number;
}

export interface DistributionSlice extends CategoryTotal {
  /** Basis points (1/100 %), rounded to the nearest. */
  percentageBp: number;
  percentage: number;
}

/** A date range over when each transaction was signed (Unix ms, inclusive). Omitted ends are open. */
export interface SpendingRange {
  fromMs?: number | null;
  toMs?: number | null;
}

export interface HistoryPage {
  /** 1–200. */
  limit: number;
  offset: number;
}

const OUTCOMES: readonly string[] = ["confirmed", "reverted", "pending", "unknown", "dropped", "replaced"];

const bad = (what: string): Error => new Error(`The app returned ${what} it couldn't read.`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStr = (v: unknown): v is string => typeof v === "string";
const isText = (v: unknown): v is string => isStr(v) && v.length > 0;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isCount = (v: unknown): v is number => isNum(v) && Number.isInteger(v) && v >= 0;
const isWei = (v: unknown): v is string => isStr(v) && /^\d+$/.test(v);
const isDecimal = (v: unknown): v is string => isStr(v) && /^\d+(\.\d+)?$/.test(v);
const isOutcome = (v: unknown): v is BucketTxOutcome => isStr(v) && OUTCOMES.includes(v);
const list = <T>(v: unknown, item: (x: unknown) => T, what: string): T[] => {
  if (!Array.isArray(v)) throw bad(what);
  return v.map(item);
};

function toBucket(v: unknown): Bucket {
  if (!isObj(v) || !isText(v.id) || !isText(v.name) || !isText(v.icon) || typeof v.isDefault !== "boolean" || !isCount(v.sortOrder) || typeof v.archived !== "boolean" || !isNum(v.createdAt) || !isNum(v.updatedAt)) {
    throw bad("a bucket");
  }
  return { id: v.id, name: v.name, icon: v.icon, isDefault: v.isDefault, sortOrder: v.sortOrder, archived: v.archived, createdAt: v.createdAt, updatedAt: v.updatedAt };
}

function toTransaction(v: unknown): BucketTransaction {
  if (
    !isObj(v) || !isText(v.chainId) || !isText(v.network) || !isText(v.txHash) || !isText(v.account) || !isText(v.bucketId) || !isStr(v.status) ||
    !isOutcome(v.outcome) || typeof v.countsAsSpending !== "boolean" || !isNum(v.createdAt) || !isNum(v.assignedAt) ||
    !(v.recipient === null || isText(v.recipient)) || !(v.amount === null || isDecimal(v.amount)) ||
    !(v.amountWei === null || isWei(v.amountWei)) || !(v.token === null || isText(v.token))
  ) {
    throw bad("a bucket transaction");
  }
  return {
    chainId: v.chainId, network: v.network, txHash: v.txHash, account: v.account, bucketId: v.bucketId,
    recipient: v.recipient, amount: v.amount, amountWei: v.amountWei, token: v.token,
    status: v.status, outcome: v.outcome, countsAsSpending: v.countsAsSpending, createdAt: v.createdAt, assignedAt: v.assignedAt,
  };
}

function toTokenTotal(v: unknown): TokenTotal {
  if (!isObj(v) || !isText(v.token) || !isWei(v.totalWei) || !isDecimal(v.total) || !isCount(v.transactionCount)) throw bad("a spending total");
  return { token: v.token, totalWei: v.totalWei, total: v.total, transactionCount: v.transactionCount };
}

function toCategory(v: unknown): CategoryTotal {
  if (!isObj(v) || !isText(v.bucketId) || !isText(v.name) || !isText(v.icon) || typeof v.archived !== "boolean") throw bad("a category total");
  return { bucketId: v.bucketId, name: v.name, icon: v.icon, archived: v.archived, ...toTokenTotal(v) };
}

function toSlice(v: unknown): DistributionSlice {
  if (!isObj(v) || !isCount(v.percentageBp) || v.percentageBp > 10_000 || !isNum(v.percentage)) throw bad("a spending share");
  return { ...toCategory(v), percentageBp: v.percentageBp, percentage: v.percentage };
}

function toSummary(v: unknown): SpendingSummary {
  if (
    !isObj(v) || !isText(v.chainId) || !isText(v.account) || !(v.fromMs === null || isNum(v.fromMs)) || !(v.toMs === null || isNum(v.toMs)) ||
    !isCount(v.successfulTransactions) || !isCount(v.unknownAmountTransactions) || !isCount(v.activeBuckets)
  ) {
    throw bad("a spending summary");
  }
  return {
    chainId: v.chainId, account: v.account, fromMs: v.fromMs, toMs: v.toMs, totals: list(v.totals, toTokenTotal, "spending totals"),
    successfulTransactions: v.successfulTransactions, unknownAmountTransactions: v.unknownAmountTransactions, activeBuckets: v.activeBuckets,
  };
}

const range = (r: SpendingRange = {}) => ({ fromMs: r.fromMs ?? null, toMs: r.toMs ?? null });

// ---------------------------------------------------------------- buckets

/** Buckets in display order (the eight defaults first); archived ones only when asked for. */
export const listBuckets = async (includeArchived = false): Promise<Bucket[]> =>
  list(await native<unknown>("buckets_list", { includeArchived }), toBucket, "buckets");

/** A new custom bucket: name 1–40 characters, not the name of an active bucket; icon a short lowercase name. */
export const createBucket = async (name: string, icon: string): Promise<Bucket> => toBucket(await native<unknown>("bucket_create", { name, icon }));

/** Renames an active custom bucket. The defaults can't be renamed. */
export const renameBucket = async (id: string, name: string): Promise<Bucket> => toBucket(await native<unknown>("bucket_rename", { id, name }));

/** Archives a custom bucket; its transactions keep their label. The defaults can't be archived. */
export const archiveBucket = async (id: string): Promise<Bucket> => toBucket(await native<unknown>("bucket_archive", { id }));

// ---------------------------------------------------------------- transactions

/** Files a tracked transaction under an active bucket (replacing any earlier one). Refused if it isn't tracked. */
export const assignTransactionBucket = (chainId: string, txHash: string, bucketId: string): Promise<void> =>
  native<null>("transaction_bucket_assign", { chainId, txHash, bucketId }).then(() => undefined);

/** Moves a transaction that already has a bucket to another active bucket. */
export const reassignTransactionBucket = (chainId: string, txHash: string, bucketId: string): Promise<void> =>
  native<null>("transaction_bucket_reassign", { chainId, txHash, bucketId }).then(() => undefined);

/** Makes a transaction uncategorised again; false if it had no bucket. */
export async function removeTransactionBucket(chainId: string, txHash: string): Promise<boolean> {
  const r = await native<unknown>("transaction_bucket_remove", { chainId, txHash });
  if (typeof r !== "boolean") throw bad("an answer");
  return r;
}

/** The bucket id a transaction is filed under, or null. */
export async function getTransactionBucket(chainId: string, txHash: string): Promise<string | null> {
  const r = await native<unknown>("transaction_bucket_get", { chainId, txHash });
  if (r !== null && !isText(r)) throw bad("a bucket id");
  return r;
}

/** An account's transactions in one bucket, any status (each with its outcome), newest first. */
export const listBucketTransactions = async (chainId: string, account: string, bucketId: string, r: SpendingRange, page: HistoryPage): Promise<BucketTransaction[]> =>
  list(
    await native<unknown>("bucket_transactions_list", { chainId, accountAddress: account, bucketId, ...range(r), limit: page.limit, offset: page.offset }),
    toTransaction,
    "bucket transactions",
  );

/** How many of an account's transactions (any status) one bucket holds in the range. */
export async function countBucketTransactions(chainId: string, account: string, bucketId: string, r: SpendingRange = {}): Promise<number> {
  const n = await native<unknown>("bucket_transactions_count", { chainId, accountAddress: account, bucketId, ...range(r) });
  if (!isCount(n)) throw bad("a count");
  return n;
}

// ---------------------------------------------------------------- spending

/** Confirmed categorised spending per token, transaction counts and active buckets. */
export const getSpendingSummary = async (chainId: string, account: string, r: SpendingRange = {}): Promise<SpendingSummary> =>
  toSummary(await native<unknown>("bucket_spending_summary", { chainId, accountAddress: account, ...range(r) }));

/** Each bucket's confirmed spending per token, highest first within each token (bar chart, ranked cards). */
export const getSpendingByCategory = async (chainId: string, account: string, r: SpendingRange = {}): Promise<CategoryTotal[]> =>
  list(await native<unknown>("bucket_spending_by_category", { chainId, accountAddress: account, ...range(r) }), toCategory, "category totals");

/** Each bucket's share of its token's categorised spending (pie chart). Uncategorised transactions aren't in it. */
export const getSpendingDistribution = async (chainId: string, account: string, r: SpendingRange = {}): Promise<DistributionSlice[]> =>
  list(await native<unknown>("bucket_spending_distribution", { chainId, accountAddress: account, ...range(r) }), toSlice, "spending shares");
