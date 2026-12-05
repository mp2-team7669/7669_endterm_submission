/** The token(s) are on the verified list (swap/sepolia.json + chain/config.ts), and a swap's two tokens differ. */
import type { Issue } from "../../../schemas/harness";
import { issue, verifiedToken } from "./facts";
import { VERIFIED_SYMBOLS } from "./verified";
import type { Check } from "./types";

const SLOTS: Record<string, string[]> = {
  send_crypto: ["token"],
  create_schedule: ["token"],
  swap_tokens: ["from_token", "to_token"],
};

export const tokenCheck: Check = {
  name: "token",
  run({ intent, slots }) {
    const hard: Issue[] = [];
    for (const slot of SLOTS[intent] ?? []) {
      const v = slots[slot]?.value;
      if (v && !verifiedToken(v)) {
        hard.push(issue("token.not_verified", `${v} isn't on the verified token list for Sepolia (${VERIFIED_SYMBOLS.join(", ")}).`, slot));
      }
    }
    if (intent === "swap_tokens") {
      const a = verifiedToken(slots.from_token?.value ?? "");
      const b = verifiedToken(slots.to_token?.value ?? "");
      if (a && b && a.symbol === b.symbol) hard.push(issue("swap.same_token", `You can't swap ${a.symbol} into ${a.symbol}. Pick two different tokens.`));
    }
    return { hard };
  },
};
