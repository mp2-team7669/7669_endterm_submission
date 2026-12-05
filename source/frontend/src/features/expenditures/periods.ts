/**
 * The time periods of the Expenditures screen. Each period is a row of bars (slots): a week is 7 days, a
 * month 30 days, a year 12 calendar months, all in this computer's local time, ending today (or `offset`
 * periods earlier). Pure, so it is tested without a screen.
 */
import type { CategoryTotal } from "@/features/buckets";

export type PeriodKind = "week" | "month" | "year";

export const PERIODS: { kind: PeriodKind; label: string }[] = [
  { kind: "week", label: "Week" },
  { kind: "month", label: "Month" },
  { kind: "year", label: "Year" },
];

export interface Slot {
  /** Inclusive Unix ms range of this bar (local midnight to the last millisecond of its day or month). */
  fromMs: number;
  toMs: number;
  /** Under the bar: weekday, day of the month (every 5th), or month. */
  label: string;
  /** For the summary line when the bar is selected. */
  title: string;
}

const DAY_MS = 86_400_000;
const startOfDay = (ms: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** The bars of a period, oldest first. `offset` 0 is the current period, 1 the one before it, and so on. */
export function slotsFor(kind: PeriodKind, offset: number, now: number = Date.now()): Slot[] {
  if (kind === "year") {
    const base = new Date(now);
    return Array.from({ length: 12 }, (_, i) => {
      const from = new Date(base.getFullYear(), base.getMonth() - 11 - offset * 12 + i, 1);
      const to = new Date(from.getFullYear(), from.getMonth() + 1, 1).getTime() - 1;
      return {
        fromMs: from.getTime(),
        toMs: to,
        label: from.toLocaleDateString("en-GB", { month: "short" }),
        title: from.toLocaleDateString("en-GB", { month: "long", year: "numeric" }),
      };
    });
  }
  const days = kind === "week" ? 7 : 30;
  const last = startOfDay(now) - offset * days * DAY_MS;
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(last - (days - 1 - i) * DAY_MS);
    const from = new Date(day.getFullYear(), day.getMonth(), day.getDate());
    const to = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime() - 1;
    return {
      fromMs: from.getTime(),
      toMs: to,
      label: kind === "week" ? from.toLocaleDateString("en-GB", { weekday: "short" }) : i % 5 === 0 || i === days - 1 ? String(from.getDate()) : "",
      title: from.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" }),
    };
  });
}

/** "24 Nov – 30 Nov" (days) or "Dec 2025 – Nov 2026" (months). */
export function rangeLabel(kind: PeriodKind, slots: readonly Slot[]): string {
  const first = slots[0];
  const last = slots[slots.length - 1];
  if (!first || !last) return "";
  const opts: Intl.DateTimeFormatOptions = kind === "year" ? { month: "short", year: "numeric" } : { day: "numeric", month: "short" };
  return `${new Date(first.fromMs).toLocaleDateString("en-GB", opts)} – ${new Date(last.fromMs).toLocaleDateString("en-GB", opts)}`;
}

/** What one bucket spent in a slot (ETH wei). */
export interface BucketSpend {
  bucketId: string;
  name: string;
  icon: string;
  wei: bigint;
  count: number;
}

/** ETH rows only (Rust records ETH sends; totals are never summed across tokens). */
export function ethSpend(rows: readonly CategoryTotal[]): BucketSpend[] {
  return rows
    .filter((r) => r.token === "ETH")
    .map((r) => ({ bucketId: r.bucketId, name: r.name, icon: r.icon, wei: BigInt(r.totalWei), count: r.transactionCount }));
}

export const sumWei = (rows: readonly BucketSpend[]) => rows.reduce((s, r) => s + r.wei, 0n);

/** Adds several slots' rows together per bucket, biggest first. */
export function mergeSpend(slots: readonly (readonly BucketSpend[])[]): BucketSpend[] {
  const byBucket = new Map<string, BucketSpend>();
  for (const row of slots.flat()) {
    const have = byBucket.get(row.bucketId);
    byBucket.set(row.bucketId, have ? { ...have, wei: have.wei + row.wei, count: have.count + row.count } : row);
  }
  return [...byBucket.values()].sort((a, b) => (b.wei === a.wei ? 0 : b.wei > a.wei ? 1 : -1));
}

/** Wei as ETH text: at most 6 decimals, trailing zeros dropped, "<0.000001" for a dust amount. */
export function formatEth(wei: bigint): string {
  if (wei === 0n) return "0";
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").slice(0, 6).replace(/0+$/, "");
  if (whole === 0n && !frac) return "<0.000001";
  return frac ? `${whole}.${frac}` : `${whole}`;
}
