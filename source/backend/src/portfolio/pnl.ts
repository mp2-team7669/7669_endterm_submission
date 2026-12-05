// @pipeline pnl
/**
 * Profit and loss per token for one account, by average cost (decided with ast, 2026-11-30).
 * Pure and browser-safe: no Platform, no network. The caller hands in the account's events, its live
 * balances and the prices; nothing here leaves the device.
 *
 * Rules (oldest event first):
 *   receive   +amount at the price when it arrived (that price is its cost)
 *   send      -amount at the average cost; no realized PnL (a payment isn't a sale)
 *   swap      the paid token leaves at its average cost; realized = value received - that cost.
 *             The received token comes in at that value.
 * Value is in USD. An amount whose price at the time is unknown gets no cost: it ends up "untracked".
 *
 * At the end the ledger is checked against the live balance (balanceOf is the truth, chain/README.md
 * rule 2): a ledger above the balance (gas, scheduled payments without details, ETH moved by a
 * contract) is scaled down at the average cost; a balance above the ledger (held before PAWS saw it)
 * gets an estimated cost, the price at `openingAt` (when PAWS first saw the account; decided with
 * ast, 2026-11-30), and counts as `estimated`. Without a price then it is `untracked`, out of the PnL.
 *
 * shortcut: JS numbers, not bigint: fine for a display figure to the cent; use exact decimals if this
 * ever feeds a tax report or a policy check.
 */

export type PnlEvent =
  | { kind: "receive"; at: number; token: string; amount: number }
  | { kind: "send"; at: number; token: string; amount: number }
  | { kind: "swap"; at: number; tokenIn: string; amountIn: number; tokenOut: string; amountOut: number };

export interface TokenPnl {
  token: string;
  /** Live balance. */
  held: number;
  /** Part of `held` with a known cost; the PnL is about this part only. */
  tracked: number;
  /** Part of `held` with no cost at all (no price at the time, not even an estimate); not in the PnL. */
  untracked: number;
  /** Part of `tracked` whose cost is estimated (held before PAWS saw it, priced at `openingAt`). */
  estimated: number;
  /** USD per token; null when nothing tracked is left. */
  avgCost: number | null;
  /** USD paid for `tracked`. */
  cost: number;
  /** USD per token now; null without a current price. */
  price: number | null;
  /** USD value of `tracked` now; null without a current price. */
  value: number | null;
  unrealized: number | null;
  unrealizedPct: number | null;
  /** USD locked in by swaps. */
  realized: number;
}

export interface PnlResult {
  tokens: TokenPnl[];
  total: { cost: number; value: number | null; unrealized: number | null; unrealizedPct: number | null; realized: number };
}

export type PriceAt = (token: string, at: number) => number | null;
export type PriceNow = (token: string) => number | null;

/** Below this a ledger and a balance count as equal (formatting dust). */
const DUST = 1e-9;

export function computePnl(events: readonly PnlEvent[], balances: Readonly<Record<string, number>>, priceAt: PriceAt, priceNow: PriceNow, openingAt?: number): PnlResult {
  const book = new Map<string, { qty: number; cost: number; realized: number }>();
  const entry = (token: string) => {
    let e = book.get(token);
    if (!e) book.set(token, (e = { qty: 0, cost: 0, realized: 0 }));
    return e;
  };
  const valid = (n: number) => Number.isFinite(n) && n > 0;
  /** Takes up to `amount` out at the average cost; returns how much came out of the tracked part and its cost. */
  const takeOut = (token: string, amount: number) => {
    const e = entry(token);
    const out = Math.min(amount, e.qty);
    const cost = e.qty > 0 ? (e.cost * out) / e.qty : 0;
    e.qty -= out;
    e.cost -= cost;
    if (e.qty <= DUST) e.qty = e.cost = 0;
    return { out, cost };
  };

  for (const ev of [...events].sort((a, b) => a.at - b.at)) {
    if (ev.kind === "receive") {
      const p = priceAt(ev.token, ev.at);
      if (!valid(ev.amount) || p === null) continue; // no cost known: becomes untracked at the end
      const e = entry(ev.token);
      e.qty += ev.amount;
      e.cost += ev.amount * p;
    } else if (ev.kind === "send") {
      if (valid(ev.amount)) takeOut(ev.token, ev.amount);
    } else {
      if (!valid(ev.amountIn) || !valid(ev.amountOut)) continue;
      const pOut = priceAt(ev.tokenOut, ev.at);
      const pIn = priceAt(ev.tokenIn, ev.at);
      // What the swap was worth: the received side's price, else the paid side's.
      const worth = pOut !== null ? ev.amountOut * pOut : pIn !== null ? ev.amountIn * pIn : null;
      const { out, cost } = takeOut(ev.tokenIn, ev.amountIn);
      if (worth !== null && out > 0) entry(ev.tokenIn).realized += (worth * out) / ev.amountIn - cost;
      if (worth !== null) {
        const e = entry(ev.tokenOut);
        e.qty += ev.amountOut;
        e.cost += worth;
      }
    }
  }

  const tokens: TokenPnl[] = [];
  for (const token of new Set([...Object.keys(balances), ...book.keys()])) {
    const held = Math.max(0, balances[token] ?? 0);
    const e = entry(token);
    if (e.qty > held + DUST) {
      // Left without a record (gas, payments without details): out at the average cost.
      e.cost = e.qty > 0 ? (e.cost * held) / e.qty : 0;
      e.qty = held;
    }
    const missing = held - e.qty;
    const opening = missing > DUST && openingAt !== undefined ? priceAt(token, openingAt) : null;
    if (opening !== null) {
      e.qty = held;
      e.cost += missing * opening;
    }
    const tracked = e.qty;
    const untracked = Math.max(0, held - tracked);
    if (held <= DUST && e.realized === 0) continue;
    const now = priceNow(token);
    const value = now === null ? null : tracked * now;
    const unrealized = value === null ? null : value - e.cost;
    tokens.push({
      token,
      held,
      tracked,
      untracked: untracked <= DUST ? 0 : untracked,
      estimated: opening !== null ? missing : 0,
      avgCost: tracked > DUST ? e.cost / tracked : null,
      cost: e.cost,
      price: now,
      value,
      unrealized,
      unrealizedPct: unrealized !== null && e.cost > 0 ? (unrealized / e.cost) * 100 : null,
      realized: e.realized,
    });
  }

  const cost = tokens.reduce((s, t) => s + t.cost, 0);
  const priced = tokens.every((t) => t.value !== null || t.tracked <= DUST);
  const value = priced ? tokens.reduce((s, t) => s + (t.value ?? 0), 0) : null;
  const unrealized = value === null ? null : value - cost;
  return {
    tokens,
    total: { cost, value, unrealized, unrealizedPct: unrealized !== null && cost > 0 ? (unrealized / cost) * 100 : null, realized: tokens.reduce((s, t) => s + t.realized, 0) },
  };
}

/** The close nearest to `at` in [time ms, price] points sorted oldest first; null when there are none. */
export function nearestPrice(points: readonly (readonly [number, number])[], at: number): number | null {
  if (points.length === 0) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]![0] < at) lo = mid + 1;
    else hi = mid;
  }
  const after = points[lo]!;
  const before = points[lo - 1];
  return before && at - before[0] < after[0] - at ? before[1] : after[1];
}
