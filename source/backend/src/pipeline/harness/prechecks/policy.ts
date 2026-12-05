/**
 * The user's permissions (paws.security.json "policy"), checked early so the reply can say why.
 * The decider checks the actual proposal again (tx/policy.ts); this never replaces that.
 */
import { parseEther } from "viem";
import type { Issue } from "../../../schemas/harness";
import { isEth, issue, resolveAmount, spentTokenSlot, verifiedToken } from "./facts";
import type { Check } from "./types";

export const policyCheck: Check = {
  name: "policy",
  run(input) {
    const { policy } = input.config;
    const hard: Issue[] = [];
    const token = verifiedToken(input.slots[spentTokenSlot(input.intent)]?.value ?? "");
    if ((input.intent === "send_crypto" || input.intent === "create_schedule") && token && !isEth(token) && !policy.allowContractCalls) {
      hard.push(issue("policy.token_sends_off", `Your permissions allow plain ETH sends only, so I can't send ${token.symbol}.`, "token"));
    }
    const amount = resolveAmount(input);
    if (amount) {
      let over = false;
      try {
        if (isEth(token)) {
          over = parseEther(amount.value) > parseEther(policy.maxValueEth);
        } else if (token && token.rateUsd !== null && token.rateUsd > 0) {
          const ethRateUsd = verifiedToken("ETH")?.rateUsd ?? 3000;
          const maxUsd = Number(policy.maxValueEth) * ethRateUsd;
          const usd = Number(amount.value) * token.rateUsd;
          over = !Number.isFinite(usd) || !Number.isFinite(maxUsd) || usd > maxUsd;
        }
      } catch {
        over = false; // amount.ts reports a malformed amount
      }
      if (over) hard.push(issue("policy.max_value", `That's more than your limit of ${policy.maxValueEth} ETH per transaction.`, "amount"));
    }
    return { hard };
  },
};
