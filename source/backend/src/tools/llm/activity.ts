// @pipeline tools
/**
 * What the model may learn about the wallet's own past payments: sizes and counts, never values.
 * Code reads the recorded transactions (recipient, amount, token, bucket, status, time), works out the
 * numbers, and hands the model only coarse labels, counts and shares rounded to 5. The exact figures stay in
 * code, which writes them into the reply after the model answers (docs: goal 261202-agent-summaries).
 */
import { roughPct } from "./tools";

/** One recorded transaction, as much of it as the summaries need. */
export interface ActivityTx {
  /** Recipient address (lower or mixed case), when the app recorded it. */
  to?: string | undefined;
  /** Decimal string; empty when unknown. */
  amount: string;
  token: string;
  status: "confirmed" | "pending" | "failed";
  /** Unix ms. */
  createdAt: number;
  /** The spending bucket's id, when the transaction was filed under one. */
  bucketId?: string | undefined;
  kind?: "send" | "swap" | undefined;
}

export type Period = "week" | "month";
export const PERIOD_MS: Record<Period, number> = { week: 7 * 86_400_000, month: 30 * 86_400_000 };

/** The buckets every wallet has. Any other id is the user's own label and is never shown to the model. */
export const DEFAULT_BUCKETS: ReadonlySet<string> = new Set(["food", "clothes", "education", "travel", "shopping", "entertainment", "bills_utilities", "others"]);

/** How big a payment is, in words: the model never sees the dollars behind them. */
export type Size = "tiny" | "small" | "medium" | "large" | "very_large";
export function sizeOf(usd: number): Size {
  if (usd < 10) return "tiny";
  if (usd < 100) return "small";
  if (usd < 1_000) return "medium";
  if (usd < 10_000) return "large";
  return "very_large";
}

const within = (txs: readonly ActivityTx[], period: Period, now: number) => txs.filter((t) => t.createdAt >= now - PERIOD_MS[period]);

export interface BucketSummary {
  period: Period;
  buckets: { bucket: string; count: number; sharePct: number; size: Size }[];
  /** Payments with no bucket, as a rough share of the period's spending. */
  uncategorisedSharePct: number;
  /** Payments whose value could not be priced. */
  unpriced: number;
}

/** Spending by bucket over a period: counts, rough shares and a size word per bucket. Failed payments are left out. */
export function spendingByBucket(txs: readonly ActivityTx[], usdOf: (token: string) => number | null, period: Period, now = Date.now()): BucketSummary {
  const sums = new Map<string, { count: number; usd: number }>();
  let unpriced = 0;
  let total = 0;
  for (const t of within(txs, period, now)) {
    if (t.status === "failed") continue;
    const price = usdOf(t.token);
    const amount = Number(t.amount);
    if (price === null || !Number.isFinite(amount) || t.amount === "") {
      unpriced += 1;
      continue;
    }
    const usd = amount * price;
    const key = t.bucketId === undefined ? "uncategorised" : DEFAULT_BUCKETS.has(t.bucketId) ? t.bucketId : "custom";
    const row = sums.get(key) ?? { count: 0, usd: 0 };
    row.count += 1;
    row.usd += usd;
    sums.set(key, row);
    total += usd;
  }
  const share = (usd: number) => roughPct(BigInt(Math.round(usd * 100)), BigInt(Math.max(Math.round(total * 100), 1)));
  const named = [...sums].filter(([k]) => k !== "uncategorised").sort((a, b) => b[1].usd - a[1].usd);
  return {
    period,
    buckets: named.map(([bucket, r]) => ({ bucket, count: r.count, sharePct: share(r.usd), size: sizeOf(r.usd) })),
    uncategorisedSharePct: share(sums.get("uncategorised")?.usd ?? 0),
    unpriced,
  };
}

export interface ActivitySummary {
  period: Period;
  sends: number;
  swaps: number;
  pending: number;
  failed: number;
  /** Different recipients paid in the period. */
  recipients: number;
  /** Of those, how many were paid for the first time in the period. */
  newRecipients: number;
  /** Size word of the biggest payment, when priceable. */
  biggest: Size | null;
}

/** What happened lately, as counts. */
export function recentActivity(txs: readonly ActivityTx[], usdOf: (token: string) => number | null, period: Period, now = Date.now()): ActivitySummary {
  const inside = within(txs, period, now);
  const before = new Set(txs.filter((t) => t.createdAt < now - PERIOD_MS[period] && t.to).map((t) => t.to!.toLowerCase()));
  const paid = new Set(inside.filter((t) => t.to).map((t) => t.to!.toLowerCase()));
  let biggest = 0;
  for (const t of inside) {
    const p = usdOf(t.token);
    const a = Number(t.amount);
    if (p !== null && Number.isFinite(a) && t.amount !== "") biggest = Math.max(biggest, a * p);
  }
  return {
    period,
    sends: inside.filter((t) => (t.kind ?? "send") === "send").length,
    swaps: inside.filter((t) => t.kind === "swap").length,
    pending: inside.filter((t) => t.status === "pending").length,
    failed: inside.filter((t) => t.status === "failed").length,
    recipients: paid.size,
    newRecipients: [...paid].filter((a) => !before.has(a)).length,
    biggest: biggest > 0 ? sizeOf(biggest) : null,
  };
}
