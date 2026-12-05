/**
 * swap_tokens (step 5): supported routes, value at most MAX_TX_USD at the swap list's reference
 * rates (same rule as swap.prepare), slippage
 * at most MAX_SLIPPAGE_BPS, and a route exists. Token checks are token.ts's, balance is balance.ts's.
 */
import type { Issue } from "../../../schemas/harness";
import { MAX_SLIPPAGE_BPS } from "../../../swap/aggregator";
import { supportsAtomicSwapPair } from "../../../tx/policy";
import { formatUsd, isEth, issue, resolveAmount, verifiedToken } from "./facts";
import type { Check } from "./types";

/** Mirrors swap/execute.ts MAX_TX_USD (that module is Node-only); a test keeps them equal. */
export const SWAP_MAX_TX_USD = 10_000;
/** Above this, a soft warning. TODO(tuning): rough value. */
export const PRICE_IMPACT_WARN_PCT = 3;

/** "0.5%", "0.5 percent", "50 bps" -> basis points; null if unreadable. */
export function slippageBps(text: string): number | null {
  const t = text.trim().toLowerCase();
  const bps = /^(\d+(?:\.\d+)?)\s*(?:bps|bp|basis points?)$/.exec(t);
  if (bps) return Math.round(Number(bps[1]));
  const pct = /^(\d+(?:\.\d+)?)\s*(?:%|percent|pc)?$/.exec(t);
  return pct ? Math.round(Number(pct[1]) * 100) : null;
}

export const swapCheck: Check = {
  name: "swap",
  run(input) {
    if (input.intent !== "swap_tokens") return {};
    const hard: Issue[] = [];
    const soft: Issue[] = [];
    const from = verifiedToken(input.slots.from_token?.value ?? "");
    const to = verifiedToken(input.slots.to_token?.value ?? "");
    if (from && to && !isEth(from) && !supportsAtomicSwapPair(from.symbol, to.symbol)) {
      hard.push(issue("swap.unsupported_pair", "For token-input swaps, use USDC to WETH or ETH.", "to_token"));
    }
    if (from && isEth(from) && to && isEth(to)) hard.push(issue("swap.to_eth", "Choose a different token to receive.", "to_token"));

    const amount = resolveAmount(input);
    if (amount && from?.rateUsd) {
      const usd = Number(amount.value) * from.rateUsd;
      if (usd > SWAP_MAX_TX_USD) {
        hard.push(issue("swap.over_usd_cap", `That swap is worth about ${formatUsd(usd)}, above the per-swap cap of ${formatUsd(SWAP_MAX_TX_USD)}.`, "amount"));
      }
    }

    const s = input.slots.slippage?.value;
    if (s !== undefined) {
      const bps = slippageBps(s);
      if (bps === null || bps < 1 || bps > MAX_SLIPPAGE_BPS) {
        hard.push(issue("swap.slippage", `Slippage must be between 0.01% and ${MAX_SLIPPAGE_BPS / 100}%.`, "slippage"));
      }
    }

    const q = input.chain.quote;
    if (q && !q.ok && from && to && !hard.length) {
      hard.push(issue("swap.no_route", `I couldn't find a route from ${from.symbol} to ${to.symbol} on Sepolia right now.`));
    }
    if (q?.ok && q.priceImpactPct !== null && q.priceImpactPct > PRICE_IMPACT_WARN_PCT) {
      soft.push(issue("swap.price_impact", `This swap moves the price by about ${q.priceImpactPct.toFixed(1)}%, so you get noticeably less than the market rate.`));
    }
    return { hard, soft };
  },
};
