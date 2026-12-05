// @pipeline zkapi-payment
/**
 * Credits are a display unit for the AI balance: Rust holds the balance in gwei (zkapi.status), and the screen shows it
 * at CREDITS_PER_ETH. A tier is only an ETH amount for `zkapi.deposit { amountGwei }`: its credits follow from that rate,
 * so what a tier promises is what "Credits left" shows after paying. No bonus exists on chain, so none is shown.
 */

export const CREDITS_PER_ETH = 34_000;

/**
 * The ETH that buys `credits` at CREDITS_PER_ETH, in whole gwei rounded up, so paying it shows exactly that many
 * credits afterwards (creditsFor rounds to the nearest credit; the extra is under one gwei).
 */
export function ethForCredits(credits: number): string {
  const gwei = (BigInt(credits) * 1_000_000_000n + BigInt(CREDITS_PER_ETH) - 1n) / BigInt(CREDITS_PER_ETH);
  return `${gwei / 1_000_000_000n}.${(gwei % 1_000_000_000n).toString().padStart(9, "0")}`.replace(/\.?0+$/, "");
}

/** Round credit amounts; each price is what buys exactly that many credits (engineer's decision, 2026-12-04). */
export const TIERS = [
  { id: "starter", name: "Starter", credits: 50, eth: ethForCredits(50) },
  { id: "regular", name: "Regular", credits: 100, eth: ethForCredits(100), best: true },
  { id: "heavy", name: "Heavy", credits: 250, eth: ethForCredits(250) },
] as const;

/** PLACEHOLDER(credits-per-message): the design's average for one NEAR AI message; the real charge is per token (pinned peg). */
export const CREDITS_PER_MESSAGE = 3;

/** The vault's minimum deposit (ZKRoutstr pins `min_deposit_gwei`); Rust refuses anything below it. */
export const MIN_DEPOSIT_GWEI = 1_000_000n;

export const creditsFor = (eth: number): number => Math.round(eth * CREDITS_PER_ETH);

/** A typed ETH amount as whole gwei, exactly (no float), or null when it isn't a plain positive decimal with ≤ 9 places. */
export function ethToGwei(text: string): bigint | null {
  const m = /^(\d*)(?:\.(\d{0,9}))?$/.exec(text.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const gwei = BigInt(m[1] || "0") * 1_000_000_000n + BigInt((m[2] ?? "").padEnd(9, "0"));
  return gwei > 0n ? gwei : null;
}
