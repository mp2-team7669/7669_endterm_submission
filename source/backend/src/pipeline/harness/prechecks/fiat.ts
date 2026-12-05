/**
 * A fiat amount ("$50", "50 dollars") is converted with the live price (Platform.prices). Only US
 * dollars can be converted; another currency or no live price asks the user for the token amount.
 */
import { formatUsd, issue, parseAmount, resolveAmount, spentTokenSlot, verifiedToken } from "./facts";
import type { Check } from "./types";

export const fiatCheck: Check = {
  name: "fiat",
  run(input) {
    const a = parseAmount(input);
    if (a.kind !== "fiat") return {};
    const token = verifiedToken(input.slots[spentTokenSlot(input.intent)]?.value ?? "");
    if (!token) return {};
    if (a.currency !== "usd") {
      return { clarify: [issue("amount.unsupported_fiat", `I can only convert US dollars. How much ${token.symbol} is that?`, "amount")] };
    }
    const r = resolveAmount(input);
    if (!r?.fromFiat) {
      return { clarify: [issue("amount.no_price", `I don't have a live ${token.symbol} price right now. How much ${token.symbol} should it be?`, "amount")] };
    }
    return {
      soft: [
        issue(
          "amount.converted",
          `${formatUsd(Number(r.fromFiat.amount))} is about ${r.value} ${r.token} at ${formatUsd(r.fromFiat.priceUsd)} per ${r.token}.`,
          "amount",
        ),
      ],
    };
  },
};
