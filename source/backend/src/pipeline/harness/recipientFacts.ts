// @pipeline decider
/**
 * "Is 0x… safe? have I paid it before?" answered from code (postmortem R-010). What PAWS knows about one
 * address comes from the wallet's own data: saved contact, own account, payments recorded, contract code,
 * a look-alike of a known address. The model is never asked: it has none of these facts and could invent
 * them ("safe, you've paid it 3 times"). Pure: the caller gathers the facts.
 */
import type { TaggerResult } from "./taggerV2";

/** Words asking whether an address can be trusted, or about the wallet's past with it. */
const RISK_WORDS =
  /\b(?:safe|unsafe|scam(?:mer)?|legit(?:imate)?|trust(?:ed|worthy)?|risk(?:y)?|suspicious|dangerous|fraud|poison(?:ed|ing)?|fake|genuine|(?:paid|sent|send|transferred|interacted)\b[^?.!]{0,80}\bbefore)\b/i;
/** The message asks rather than orders: a question mark, or a question opener. */
const QUESTION = /\?|^\s*(?:is|are|was|can|could|should|have|has|did|do|does|would|will|tell\s+me|check)\b/i;

/**
 * The one address a recipient-safety question is about, or null. Only a question naming exactly one
 * address and no amount: "send 0.1 ETH to 0x… if it's safe" is a payment, not this question.
 */
export function recipientQuestionAddress(text: string, entities: TaggerResult["entities"]): string | null {
  if (entities.addresses.length !== 1 || entities.amounts.some((a) => /\d/.test(a))) return null;
  // "is this link safe: https://…/0x…" asks about the link, not the address in its path.
  if ((entities.urls?.length ?? 0) > 0 || /https?:\/\/|www\./i.test(text)) return null;
  if (!RISK_WORDS.test(text) || !QUESTION.test(text)) return null;
  return entities.addresses[0] ?? null;
}

export interface RecipientFacts {
  address: string;
  contactName: string | null;
  ownAccountName: string | null;
  /** Payments from this wallet to the address that PAWS recorded; null when the history couldn't be read. */
  timesPaid: number | null;
  /** Whether code is deployed there; null when the read failed. */
  contract: boolean | null;
  lookalike: { label: string; address: string } | null;
}

export function recipientFactsText(f: RecipientFacts): string {
  const lines = [
    f.ownAccountName
      ? `It is your own account "${f.ownAccountName}".`
      : f.contactName
        ? `It is your saved contact "${f.contactName}".`
        : "It is not in your saved contacts.",
    f.timesPaid === null
      ? "Your payment history couldn't be read, so I can't say whether you've paid it before."
      : f.timesPaid === 0
        ? "PAWS has no record of a payment from this wallet to it."
        : `PAWS has recorded ${f.timesPaid} payment${f.timesPaid === 1 ? "" : "s"} from this wallet to it.`,
    f.contract === null
      ? "I couldn't check whether it is a smart contract."
      : f.contract
        ? "It is a smart contract, not a person's account."
        : "It is a regular account, not a smart contract.",
  ];
  if (f.lookalike) {
    lines.push(
      `⚠ It looks like ${f.lookalike.label} (${f.lookalike.address}) but is a different address. This is how address-poisoning scams work: check every character.`,
    );
  }
  return [
    `What PAWS knows about ${f.address}:`,
    ...lines.map((l) => `• ${l}`),
    "PAWS can't tell whether an address is trustworthy. Only send to an address you got directly from the person, and check it in full.",
  ].join("\n");
}
