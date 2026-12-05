/** USD amounts shown in the user's currency at today's rate (decided with ast, 2026-11-30). */
import type { PnlResult } from "@paws/core/portfolio";

const locale = (code: string) => (code === "INR" ? "en-IN" : "en-US");

/** "$1,234.56" in `currency`, from a USD amount. */
export function money(usd: number, currency: string, rate: number): string {
  return new Intl.NumberFormat(locale(currency), {
    style: "currency",
    currency,
  }).format(usd * rate);
}

/** "+$12.40" / "−$3.10": a PnL amount, always signed, from a USD amount. */
export function signedMoney(usd: number, currency: string, rate: number): string {
  const v = usd * rate;
  const text = new Intl.NumberFormat(locale(currency), {
    style: "currency",
    currency,
  }).format(Math.abs(v));
  // Rounds to zero → no sign, so a tiny loss doesn't read as "−$0.00".
  return Math.abs(v) < 0.005 ? text : `${v < 0 ? "−" : "+"}${text}`;
}

/** What the home screen shows: a P&L per held token (by symbol) and the account's total. */
export interface PnlView {
  bySymbol: Record<string, { text: string; pct: number | null; estimated: boolean }>;
  total: { text: string; pct: number | null; realized: string | null; estimated: boolean } | null;
}

/** Tokens with no known cost or no price get no entry (the screen shows "—"); `estimated`: part of the cost is an estimate. */
export function pnlView(result: PnlResult, currency: string, rate: number): PnlView {
  const bySymbol: PnlView["bySymbol"] = {};
  for (const t of result.tokens) {
    if (t.tracked > 0 && t.unrealized !== null)
      bySymbol[t.token] = {
        text: signedMoney(t.unrealized, currency, rate),
        pct: t.unrealizedPct,
        estimated: t.estimated > 0,
      };
  }
  const { unrealized, unrealizedPct, cost, realized } = result.total;
  const total =
    unrealized !== null && (cost > 0 || realized !== 0)
      ? {
          text: signedMoney(unrealized, currency, rate),
          pct: unrealizedPct,
          realized: realized !== 0 ? signedMoney(realized, currency, rate) : null,
          estimated: result.tokens.some((t) => t.estimated > 0),
        }
      : null;
  return { bySymbol, total };
}
