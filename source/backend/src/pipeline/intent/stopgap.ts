/**
 * STOPGAP (2026-11-23), remove once the classifier is retrained with buy/sell swaps.
 *
 * The training data labels almost every "buy"/"sell" prompt unsupported_action (fiat on-ramps,
 * limit orders; only 3 of 81 are swap_tokens), so the model calls "buy 100 usdc with eth" or
 * "sell 1 eth for usdc" unsupported. Buying one token with another IS a swap.
 *
 * An unsupported_action task becomes swap_tokens (flag "relabelled_swap") only if ALL hold:
 *   - the verb is buy / sell / purchase
 *   - two tokens are named, or a token follows "with / using / for"
 *   - no fiat or payment words (card, bank, UPI, PayPal, cash, $ / ₹ amounts, dollars, …)
 *   - no limit-order or conditional words (limit, order, target, "at <price>", if, when, …)
 */
import type { Classification } from "./model";
import type { NormaliseResult } from "./normalise";

const VERBS = new Set(["buy", "sell", "purchase"]);
const FIAT = new Set([
  "card", "credit", "debit", "bank", "upi", "paypal", "cash", "fiat", "usd", "inr", "eur", "gbp", "dollar", "dollars",
  "rupee", "rupees", "euro", "euros", "pound", "pounds", "netbanking", "wire", "venmo", "gpay", "paytm", "phonepe", "moonpay",
]);
const ORDER = new Set(["limit", "order", "orders", "target", "trigger", "stop", "if", "when", "whenever", "once", "below", "above", "dips", "drops", "hits", "reaches"]);
const MARKERS = new Set(["with", "using", "for"]);

export const SWAP_PARENT = "B_transactions";

export function isBuySellSwap(c: Classification, n: NormaliseResult): boolean {
  if (c.decision.intent !== "unsupported_action" || c.decision.status !== "unsupported") return false;
  const words = n.text.split(" ");
  if (!words.some((w) => VERBS.has(w))) return false;
  if (words.some((w) => FIAT.has(w) || ORDER.has(w))) return false;
  if (/\bat <AMT>/.test(n.text)) return false; // a price: "buy 12 uni at 4.80 usdc"
  const tokens = words.filter((w) => w === "<TOKEN>").length;
  const marked = words.some((w, i) => w === "<TOKEN>" && MARKERS.has(words[i - 1] ?? ""));
  return tokens >= 2 || (tokens >= 1 && marked);
}

export function relabelAsSwap(c: Classification): Classification {
  return {
    ...c,
    decision: { ...c.decision, intent: "swap_tokens", parent: SWAP_PARENT, status: "ok", flags: [...c.decision.flags, "relabelled_swap"], alternatives: [] },
  };
}
