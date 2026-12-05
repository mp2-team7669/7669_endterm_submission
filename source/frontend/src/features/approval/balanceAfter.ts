/**
 * "Balance after" on a review card: for each asset a transaction takes from the paying account, what that account
 * holds once it confirms. Built from the wallet's own review (Rust `effects`, the fee included: folded into an ETH
 * send's line, or its own ETH "fee" line) and the account's balances. Exact decimal maths, never floats.
 *
 * The fee in `effects` is the most the network can charge, so ETH after is a floor ("at least"). A balance that
 * couldn't be read leaves its asset out rather than guessing.
 */
import type { SigningReview } from "@/lib/backend";

export interface BalanceAfter {
  asset: string;
  /** Decimal string, at least this much is left; negative means the account can't cover it. */
  after: string;
  /** ETH: the fee is counted at its maximum, so at least this much is left. */
  atLeast: boolean;
}

const DECIMAL = /^[+-]?\d+(?:\.\d+)?$/;

function parse(v: string, scale: number): bigint | null {
  if (!DECIMAL.test(v)) return null;
  const negative = v.startsWith("-");
  const [whole = "0", frac = ""] = v.replace(/^[+-]/, "").split(".");
  const units = BigInt(whole) * 10n ** BigInt(scale) + BigInt((frac + "0".repeat(scale)).slice(0, scale) || "0");
  return negative ? -units : units;
}

function format(units: bigint, scale: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / 10n ** BigInt(scale);
  const frac = (abs % 10n ** BigInt(scale)).toString().padStart(scale, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

const decimals = (v: string) => v.split(".")[1]?.length ?? 0;

/**
 * Every asset the review moves out of the account, with its balance after. Assets coming in are left out: a swap's
 * output is a quote or a minimum, not something to promise. Order follows the review's own effects.
 */
export function balancesAfter(effects: SigningReview["effects"], balances: readonly { symbol: string; balance: string | null }[]): BalanceAfter[] {
  const outAssets = [...new Set(effects.filter((e) => e.direction === "out").map((e) => e.asset))];
  const out: BalanceAfter[] = [];
  for (const asset of outAssets) {
    const balance = balances.find((b) => b.symbol.toUpperCase() === asset.toUpperCase())?.balance;
    if (balance == null) continue;
    const moves = effects.filter((e) => e.asset === asset && e.direction === "out");
    const scale = Math.max(decimals(balance), ...moves.map((e) => decimals(e.delta)));
    let units = parse(balance, scale);
    if (units === null) continue;
    let ok = true;
    for (const e of moves) {
      // An "out" delta is negative ("-0.010042"); one written without a sign still leaves the account.
      const d = parse(e.delta.startsWith("-") || e.delta.startsWith("+") ? e.delta : `-${e.delta}`, scale);
      if (d === null) {
        ok = false;
        break;
      }
      units += d > 0n ? -d : d;
    }
    if (!ok) continue;
    // The network fee is paid in ETH and counted at its maximum, so ETH after is a floor.
    out.push({ asset, after: format(units, scale), atLeast: asset.toUpperCase() === "ETH" });
  }
  return out;
}
