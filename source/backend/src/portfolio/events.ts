// @pipeline pnl
/**
 * The account's history (records.ts) as PnL events (pnl.ts), and the prices at the time. Pure: no
 * backend calls. Shared by the P&L screens (frontend features/portfolio) and the chat (load.ts).
 *
 *   received row          → receive (the incoming_transfers row: what actually arrived)
 *   your send             → send
 *   your swap             → swap; the output is the received row with the same hash when there is
 *                           one (the real amount), else the quote, and that row isn't counted again
 *   approve, failed, pending, dropped, replaced, rows without details → nothing
 *
 * shortcut: a received row's time is when the monitor saved it, not the block's time, so a payment
 * found after the app was closed is priced at the catch-up time; store the block time to fix it.
 */
import { nearestPrice, type PnlEvent, type PriceAt } from "./pnl";
import type { TxRecord } from "./records";

/** Shown at $1, as in the price feed (backend/src/prices/feed.ts). */
const PEGGED = new Set(["USDC", "USDT", "DAI"]);
/** Priced as ETH (1 WETH = 1 ETH, as in the price feed). */
const ETH_LIKE = new Set(["ETH", "WETH"]);

const num = (s: string) => Number(s);
const settled = (t: TxRecord) => (t.status === "included" || t.status === "finalized") && t.receiptStatus === 1;

export function toPnlEvents(records: readonly TxRecord[]): PnlEvent[] {
  const ok = records.filter((t) => settled(t) && t.details);
  const received = ok.filter((t) => t.details!.kind === "receive");
  const swapOutputs = new Set<TxRecord>();
  const events: PnlEvent[] = [];
  for (const t of ok) {
    const d = t.details!;
    if (d.kind === "send")
      events.push({
        kind: "send",
        at: t.createdAt,
        token: d.token,
        amount: num(d.amount),
      });
    else if (d.kind === "swap" && d.received) {
      const actual = received.find((r) => r.txHash.toLowerCase() === t.txHash.toLowerCase() && r.details!.token === d.received!.token);
      if (actual) swapOutputs.add(actual);
      events.push({
        kind: "swap",
        at: t.createdAt,
        tokenIn: d.token,
        amountIn: num(d.amount),
        tokenOut: d.received.token,
        amountOut: num(actual?.details!.amount ?? d.received.amount),
      });
    }
  }
  for (const r of received)
    if (!swapOutputs.has(r))
      events.push({
        kind: "receive",
        at: r.createdAt,
        token: r.details!.token,
        amount: num(r.details!.amount),
      });
  return events;
}

/** Price at a time: stables at $1, ETH/WETH from ETH's [time, close] points, others unknown. */
export function priceAtFrom(ethPoints: readonly (readonly [number, number])[]): PriceAt {
  return (token, at) => (PEGGED.has(token) ? 1 : ETH_LIKE.has(token) ? nearestPrice(ethPoints, at) : null);
}

/**
 * When PAWS first saw the account, for the estimated cost: the earlier of when Rust started watching
 * it (`monitored_accounts.created_at`) and its oldest saved record (older for accounts that predate
 * monitoring); `now` when there is neither.
 */
export function openingTime(monitoredSince: number | null, records: readonly TxRecord[], now: number): number {
  const times = [...(monitoredSince !== null && monitoredSince > 0 ? [monitoredSince] : []), ...records.map((r) => r.createdAt)];
  return times.length ? Math.min(...times) : now;
}

/** Which ETH chart ranges cover events back to `oldest` (finest first; nearestPrice picks the closest close). */
export function rangesFor(oldest: number, now: number): ("1W" | "1M" | "All")[] {
  const age = now - oldest;
  const day = 86_400_000;
  return age > 29 * day ? ["1W", "1M", "All"] : age > 6.5 * day ? ["1W", "1M"] : ["1W"];
}
