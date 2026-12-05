/** The amount is a number above 0 with no more decimals than the token has. Fiat amounts are fiat.ts's. */
import { issue, parseAmount, spentTokenSlot, toRaw, verifiedToken } from "./facts";
import type { Check } from "./types";

export const amountCheck: Check = {
  name: "amount",
  run(input) {
    const a = parseAmount(input);
    if (a.kind === "missing" || a.kind === "fiat") return {};
    if (a.kind === "invalid") return { hard: [issue("amount.invalid", "I couldn't read that amount. Use a number like 0.01.", "amount")] };
    const token = verifiedToken(input.slots[spentTokenSlot(input.intent)]?.value ?? "");
    if (!token) return {}; // token.ts reports it
    const raw = toRaw(a.value, token.decimals);
    if (raw === null) {
      return { hard: [issue("amount.too_many_decimals", `${token.symbol} has at most ${token.decimals} decimal places; ${a.value} has more.`, "amount")] };
    }
    if (raw === 0n) return { hard: [issue("amount.zero", "The amount must be more than 0.", "amount")] };
    return {};
  },
};
