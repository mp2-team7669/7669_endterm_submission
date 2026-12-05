/**
 * The recipient of a send or schedule (step 5, "Recipient"):
 *   0x address  valid, checksum matches when mixed case, not zero; own account (soft); a contract (hard
 *               unless the policy allows contract calls, then soft)
 *   ENS name    must resolve on Sepolia (hard)
 *   plain name  one saved contact -> use it; none or several -> ask (clarify)
 *   poisoning   not a saved contact but looks like one (same first 4 and last 4 hex) -> soft, strong wording
 */
import { getAddress, isAddress, zeroAddress } from "viem";
import type { Issue } from "../../../schemas/harness";
import { isPlainAccount } from "../../../tx/delegator";
import { issue } from "./facts";
import type { Check, CheckInput, ResolvedRecipient } from "./types";

/** "0x5290…9EE7" */
export function shortAddress(address: string): string {
  const a = isAddress(address, { strict: false }) ? getAddress(address) : address;
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

export const recipientCheck: Check = {
  name: "recipient",
  run({ chain, ctx, config }) {
    const r = chain.recipient;
    if (!r) return {};
    const hard: Issue[] = [];
    const soft: Issue[] = [];

    if (r.input.kind === "address") {
      const v = r.input.value;
      if (!isAddress(v, { strict: false })) return { hard: [issue("recipient.invalid", "That isn't a valid Ethereum address. Check it and try again.", "recipient")] };
      if (!isAddress(v, { strict: true })) {
        return { hard: [issue("recipient.bad_checksum", "That address has a capitalisation error (its checksum doesn't match). It may have a typo; copy it again.", "recipient")] };
      }
      if (v.toLowerCase() === zeroAddress) return { hard: [issue("recipient.zero_address", "That's the zero address: anything sent there is lost forever.", "recipient")] };
    }
    if (r.input.kind === "ens" && !r.address) {
      return { hard: [issue("recipient.ens_unresolved", `I couldn't find an address for ${r.input.value} on Sepolia.`, "recipient")] };
    }
    if (r.input.kind === "name") {
      if (r.matches.length === 0) {
        return { clarify: [issue("recipient.unknown_name", `I don't have ${r.input.value} saved. What's the address?`, "recipient")] };
      }
      if (r.matches.length > 1) {
        const list = r.matches.map((m) => shortAddress(m.address)).join(" or ");
        return { clarify: [issue("recipient.ambiguous_name", `You have ${r.matches.length} contacts named ${r.input.value}: ${list}. Which one?`, "recipient")] };
      }
    }
    if (!r.address) return {};

    const addr = r.address.toLowerCase();
    if (ctx?.from.toLowerCase() === addr || chain.ownAddresses.includes(addr)) {
      soft.push(issue("recipient.own_account", "This is one of your own accounts.", "recipient"));
    }
    if (r.code !== null && !isPlainAccount(r.code)) {
      const msg = "This address is a smart contract, not a person's account.";
      if (config.policy.allowContractCalls) soft.push(issue("recipient.contract", `${msg} Make sure it can receive this.`, "recipient"));
      else hard.push(issue("recipient.contract", `${msg} Your permissions don't allow sending to contracts.`, "recipient"));
    }
    if (!r.contact && r.lookalike) {
      soft.push(
        issue(
          "recipient.possible_poisoning",
          `Careful: this address looks like your contact ${r.lookalike.name}'s (${shortAddress(r.lookalike.address)}) but is a different address. Scammers use look-alike addresses; check every character.`,
          "recipient",
        ),
      );
    }
    return { hard, soft };
  },
};

/** The recipient the checks settled on, for the plan and the review card. */
export function resolvedRecipient(input: Pick<CheckInput, "chain">): ResolvedRecipient | null {
  const r = input.chain.recipient;
  if (!r?.address || !isAddress(r.address, { strict: false })) return null;
  const address = getAddress(r.address);
  if (r.contact) return { address, label: "saved contact", name: r.contact.name };
  if (r.input.kind === "ens") return { address, label: "ENS name", name: r.input.value };
  return { address, label: "new address", name: null };
}
