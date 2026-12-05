// @pipeline decider
/**
 * "How much have I spent on food?" answered by code from the wallet's own recorded payments (app only, before the
 * turn). The model is never asked: it only gets coarse summaries, so it could not give the number, and the exact
 * figures never need to leave the device. The reply is a fixed template filled with the user's own values.
 * Spending counts only confirmed payments (docs/spending-buckets.md); the dollar value is today's price.
 */
import type { ActivityTx } from "../../tools/llm/activity";

export const SPEND_RULE = "spending.from_history";

export type SpendPeriod = "week" | "month" | "all";
export interface SpendingQuestion {
  /** A default bucket's id, or null for "by bucket / by category". */
  bucket: string | null;
  period: SpendPeriod;
}

/** What people call each default bucket. */
const BUCKET_WORDS: [RegExp, string][] = [
  [/\b(?:food|groceries|grocery|dining|restaurants?|eating)\b/i, "food"],
  [/\b(?:clothes|clothing|fashion)\b/i, "clothes"],
  [/\b(?:education|school|tuition|courses?)\b/i, "education"],
  [/\b(?:travel|trips?|flights?)\b/i, "travel"],
  [/\bshopping\b/i, "shopping"],
  [/\b(?:entertainment|movies?|games?|gaming)\b/i, "entertainment"],
  [/\b(?:bills?|utilities|utility)\b/i, "bills_utilities"],
  [/\bothers?\b/i, "others"],
];
const NAMES: Record<string, string> = { food: "Food", clothes: "Clothes", education: "Education", travel: "Travel", shopping: "Shopping", entertainment: "Entertainment", bills_utilities: "Bills & utilities", others: "Others", uncategorised: "No bucket" };

const SPEND = /\b(?:spen[dt]|spending|expenses?|expenditure)\b/i;
const BY_BUCKET = /\b(?:buckets?|categor(?:y|ies))\b/i;
/** A message that also asks to move money goes to the turn. */
const ACTS = /\b(?:send|transfer|swap|buy|sell|pay|bhej\w*|approve|schedule)\b/i;
const MAX_CHARS = 140;

export function readSpendingQuestion(text: string): SpendingQuestion | null {
  const t = text.trim();
  if (t.length === 0 || t.length > MAX_CHARS || !SPEND.test(t) || ACTS.test(t) || /\d/.test(t)) return null;
  const bucket = BUCKET_WORDS.find(([re]) => re.test(t))?.[1] ?? null;
  if (!bucket && !BY_BUCKET.test(t)) return null;
  const period: SpendPeriod = /\b(?:this\s+week|last\s+week|past\s+week|weekly|7\s*days)\b/i.test(t) ? "week" : /\b(?:all\s+time|ever|in\s+total|overall|so\s+far)\b/i.test(t) ? "all" : "month";
  return { bucket, period };
}

const DAY = 86_400_000;
const WINDOW: Record<SpendPeriod, number> = { week: 7 * DAY, month: 30 * DAY, all: Infinity };
const LABEL: Record<SpendPeriod, string> = { week: "in the last 7 days", month: "in the last 30 days", all: "in total" };

const SCALE = 18;
const toUnits = (d: string): bigint | null => {
  if (!/^\d+(?:\.\d+)?$/.test(d)) return null;
  const [w = "0", f = ""] = d.split(".");
  return BigInt(w) * 10n ** BigInt(SCALE) + BigInt(f.padEnd(SCALE, "0").slice(0, SCALE));
};
const fromUnits = (u: bigint): string => {
  const frac = (u % 10n ** BigInt(SCALE)).toString().padStart(SCALE, "0").replace(/0+$/, "");
  const whole = (u / 10n ** BigInt(SCALE)).toString();
  return frac ? `${whole}.${frac}` : whole;
};
const usdText = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

interface Row {
  count: number;
  totals: Map<string, bigint>;
  usd: number;
  unpriced: number;
}

/** "3 payments, 0.03 ETH (about $90.00)". */
function describe(r: Row): string {
  const amounts = [...r.totals].map(([token, u]) => `${fromUnits(u)} ${token}`).join(" + ");
  const worth = r.unpriced === 0 && r.usd > 0 ? ` (about ${usdText(r.usd)})` : r.usd > 0 ? ` (about ${usdText(r.usd)} for the ones with a price)` : "";
  return `${r.count} ${r.count === 1 ? "payment" : "payments"}${amounts ? `, ${amounts}` : ""}${worth}`;
}

/** The reply, from confirmed payments only. `usdOf` gives today's USD price for a symbol, or null. */
export function answerSpending(txs: readonly ActivityTx[], usdOf: (token: string) => number | null, q: SpendingQuestion, now = Date.now()): string {
  const rows = new Map<string, Row>();
  for (const t of txs) {
    if (t.status !== "confirmed" || now - t.createdAt > WINDOW[q.period]) continue;
    const units = toUnits(t.amount);
    if (units === null) continue;
    const key = t.bucketId === undefined ? "uncategorised" : t.bucketId;
    const row = rows.get(key) ?? { count: 0, totals: new Map(), usd: 0, unpriced: 0 };
    row.count += 1;
    const token = t.token.toUpperCase();
    row.totals.set(token, (row.totals.get(token) ?? 0n) + units);
    const price = usdOf(token);
    if (price === null) row.unpriced += 1;
    else row.usd += Number(fromUnits(units)) * price;
    rows.set(key, row);
  }
  const when = LABEL[q.period];
  if (q.bucket) {
    const r = rows.get(q.bucket);
    return r ? `${NAMES[q.bucket]} ${when}: ${describe(r)}.` : `No payments filed under ${NAMES[q.bucket]} ${when}.`;
  }
  if (rows.size === 0) return `No confirmed payments ${when}.`;
  const order = [...rows].sort((a, b) => b[1].usd - a[1].usd || b[1].count - a[1].count);
  const lines = order.map(([key, r]) => `• ${NAMES[key] ?? "Your own bucket"}: ${describe(r)}`);
  return `Spending by bucket ${when}:\n${lines.join("\n")}`;
}
