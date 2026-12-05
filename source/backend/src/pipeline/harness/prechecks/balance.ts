/**
 * Enough funds (step 5, "Balance"): ETH amount + gas, or token amount + ETH for gas. Gas is an
 * estimate from typical units x the current worst-case fee; send.prepare estimates the real draft.
 * create_schedule is not checked here: its first payment is a soft warning (schedule.ts).
 */
import type { Issue } from "../../../schemas/harness";
import { APPROX_SWAP_GAS } from "../../../tx/fee";
import { formatAbout, GAS_UNITS, isEth, issue, resolveAmount, toRaw, verifiedToken } from "./facts";
import type { Check, CheckInput } from "./types";

/** Worst-case gas cost in wei, or null when the fee is unknown. */
export function gasCost(input: CheckInput): bigint | null {
  const { chain, intent } = input;
  if (chain.maxFeePerGas === null) return null;
  let units: bigint;
  if (intent === "swap_tokens") {
    const quoted = chain.quote?.ok ? BigInt(chain.quote.estimatedGas) : APPROX_SWAP_GAS;
    const from = verifiedToken(input.slots.from_token?.value ?? "");
    units = quoted + (from && !isEth(from) ? GAS_UNITS.approval : 0n);
  } else {
    const token = verifiedToken(input.slots.token?.value ?? "");
    units = token && !isEth(token) ? GAS_UNITS.tokenTransfer : GAS_UNITS.ethTransfer;
  }
  return units * chain.maxFeePerGas;
}

export const balanceCheck: Check = {
  name: "balance",
  run(input) {
    if (input.intent !== "send_crypto" && input.intent !== "swap_tokens") return {};
    const amount = resolveAmount(input);
    const token = amount && verifiedToken(amount.token);
    if (!amount || !token) return {};
    const raw = toRaw(amount.value, token.decimals);
    if (raw === null || raw === 0n) return {};
    const eth = input.chain.balances.ETH ?? null;
    const gas = gasCost(input);
    const hard: Issue[] = [];

    if (isEth(token)) {
      if (eth === null) return {};
      const need = raw + (gas ?? 0n);
      if (eth < need) {
        const including = gas === null ? "" : " including gas";
        hard.push(issue("balance.insufficient", `You have about ${formatAbout(eth, 18)} ETH; this needs about ${formatAbout(need, 18)} ETH${including}.`, "amount"));
      }
      return { hard };
    }

    const held = input.chain.balances[token.symbol] ?? null;
    if (held !== null && held < raw) {
      hard.push(
        issue(
          "balance.insufficient_token",
          `You have about ${formatAbout(held, token.decimals)} ${token.symbol}; this needs ${amount.value} ${token.symbol}.`,
          "amount",
        ),
      );
    }
    if (eth !== null && gas !== null && eth < gas) {
      hard.push(issue("balance.no_gas", `You need about ${formatAbout(gas, 18)} ETH for gas, and you have about ${formatAbout(eth, 18)} ETH.`));
    }
    return { hard };
  },
};
