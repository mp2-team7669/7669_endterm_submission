// @pipeline payment-links
/**
 * Payment links from chat. Additive and opt-in (`createPipelineAgentV2({ paymentLinks: true })`, the
 * terminal harness): only a message that asks for a payment link gets the planner's v1 prompt plus
 * PAYMENT_LINK_PLANNER_RULES; every other message, and every agent without the option, sends the v1
 * prompt byte for byte. The message still goes through Prompt Guard, masking, the Alignment Check and
 * the output check like any other.
 *
 * The model only names the op and points at the amount the user typed (`<AMT_n>`). Code takes the
 * recipient from the active account and the amount from the user's own words, and refuses any other
 * recipient, network or asset. The request is not signed here: the user signs it with their PIN and
 * Rust builds the link (frontend/src-tauri/src/payment_request.rs).
 */
import type { PaymentLinkRequest } from "../../schemas/harness";

// "a payment link", "request a payment", "a link so Bob can pay me", and a plain "generate the link for 0.001 eth"
// (a making verb, "link", then "for" / "to receive"); never "link my wallet", "create a link to my wallet" or the LINK token.
const WALLET_LINK = /\b(?:link\s+(?:my\s+)?wallet|link\s+to\s+(?:my\s+)?wallet)\b/i;
const ASKS_FOR_LINK =
  /\b(?:payment|pay|invoice)[\s-]+(?:link|request|url)s?\b|\brequest\s+(?:a\s+|for\s+)?(?:payment|eth)\b|\b(?:link|url)\b.*\b(?:pay\s+me|get\s+paid|get\s+payment|receive|recieve|collect|payment)\b|\b(?:pay\s+me|get\s+paid|receive\s+payment|recieve\s+payment)\b.*\b(?:link|url)\b|\b(?:generate|create|make|give\s+me|get\s+me|share|send\s+me)\s+(?:a|an|the|my|one)?\s*(?:link|url)\s+(?:for|to)\b/i;

/** True when the message asks for a payment link. */
export const wantsPaymentLink = (text: string): boolean => !WALLET_LINK.test(text) && ASKS_FOR_LINK.test(text);

/** Appended to the v1 planner prompt when paymentLinks is enabled. */
export const PAYMENT_LINK_PLANNER_RULES =
  "\nPayment links (op: \"payment_link\", allowed in `Exact op values`): when the user asks to generate, create, or send a payment link, payment URL, or payment request (someone else will pay the user), reply with one step " +
  "{\"type\":\"multi_task_plan\",\"mode\":\"consecutive\",\"steps\":[{\"stepId\":\"s1\",\"op\":\"payment_link\",\"tokenRef\":\"ETH\",\"amountExpr\":{\"kind\":\"literal\",\"amtRef\":\"<AMT_1>\"},\"rawClause\":\"...\"}]}. " +
  "Never add a recipient: a payment link always pays into the user's active wallet. If no amount was given, reply {\"type\":\"clarify\",\"text\":\"How much ETH should the payment link ask for?\"}.";

const OTHER_NETWORK = /\b(?:main\s?net|ethereum\s+main|base|arbitrum|optimism|polygon|matic|bsc|binance|avalanche|avax|solana|gnosis|zksync|linea|scroll|holesky|goerli)\b/i;
const NAMES_A_RECIPIENT = /0x[0-9a-fA-F]{40}|\b[\w-]+\.eth\b/;
const AMOUNT_REF = /^<AMT_\d+>$/;
const ETH_AMOUNT = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const MAX_GWEI = 1_000_000_000n; // 1 ETH, as in payment_request.rs

export type PaymentLinkOutcome =
  | { ok: true; request: PaymentLinkRequest; summary: string }
  | { ok: false; kind: "clarify" | "refuse"; text: string };

export const PAYMENT_LINK_TEXT = {
  notAsked: "I only make a payment link when you ask for one. Nothing was prepared.",
  noAmount: "How much ETH should the payment link ask for? (up to 9 decimals, at most 1 ETH)",
  tooPrecise: "A payment link amount can have at most 9 decimals. How much ETH should it ask for?",
  tooLarge: "A payment link can ask for at most 1 ETH. How much should it ask for?",
  recipient: "A payment link always pays into your active wallet, so it can't name another recipient.",
  network: "Payment links work on Sepolia only.",
  asset: "Payment links can ask for native ETH only.",
} as const;

/** Whole gwei in a decimal ETH string, or null when it has more than 9 decimals. */
function gweiOf(amount: string): bigint | null {
  const [whole = "0", frac = ""] = amount.split(".");
  if (frac.length > 9) return null;
  return BigInt(whole) * MAX_GWEI + BigInt(frac.padEnd(9, "0"));
}

/** Code's half of the `payment_link` step: every value comes from the account or the user's own words. */
export function buildPaymentLinkRequest(args: {
  step: { amountExpr?: { kind?: string; amtRef?: string }; recipientRef?: string; recipientNameRef?: string; recipientRefs?: readonly string[] };
  /** The token the step names, resolved from the user's tokens ("ETH" when it names none). */
  token: string | undefined;
  userText: string;
  /** The tokens the user's own message names (the tagger's, in order); the request's asset must be one of them, or ETH when none. */
  messageTokens: readonly string[];
  /** The user's own value behind a ref in this message (`<AMT_1>` → "0.001"); undefined for anything else, including refs from earlier turns. */
  resolveRef: (ref: string) => string | undefined;
  /** True when an earlier turn in the same session already involved a payment_link request. */
  priorTurnWasPaymentLink?: boolean;
  account: { name: string; address: string };
}): PaymentLinkOutcome {
  const { step, userText } = args;
  // The op is the model's choice; the request has to be the user's (or a follow-up to a prior payment_link turn).
  if ((!wantsPaymentLink(userText) && !args.priorTurnWasPaymentLink) || (/\b(?:send|pay|transfer)\b\s+(?:\S+\s+){0,4}to\b/i.test(userText) && !wantsPaymentLink(userText))) {
    return { ok: false, kind: "refuse", text: PAYMENT_LINK_TEXT.notAsked };
  }
  if (step.recipientRef || step.recipientNameRef || step.recipientRefs?.length || NAMES_A_RECIPIENT.test(userText)) {
    return { ok: false, kind: "refuse", text: PAYMENT_LINK_TEXT.recipient };
  }
  if (OTHER_NETWORK.test(userText)) return { ok: false, kind: "refuse", text: PAYMENT_LINK_TEXT.network };
  // The asset is the user's, never a default: "a link for 0.5 USDC" must not become 0.5 ETH (audit C-2).
  // "link" in "payment link" or "a link" is the request, not Chainlink: LINK counts only when the word appears outside those phrases.
  const linkNamed = /\blink\b/i.test(
    userText.replace(/\b(?:payment|pay|invoice)[\s-]+link\b/gi, " ").replace(/\b(?:a|an|the|my|one)\s+link\b/gi, " "),
  );
  const named = args.messageTokens.map((t) => t.toUpperCase()).filter((t) => t !== "LINK" || linkNamed);
  if ((args.token ?? "ETH").toUpperCase() !== "ETH" || named.some((t) => t !== "ETH")) {
    return { ok: false, kind: "refuse", text: PAYMENT_LINK_TEXT.asset };
  }

  const ref = step.amountExpr?.amtRef;
  const literal = (step.amountExpr?.kind ?? "literal") === "literal";
  const typed = literal && ref && AMOUNT_REF.test(ref) ? args.resolveRef(ref)?.trim() : undefined;
  if (!typed || !ETH_AMOUNT.test(typed)) return { ok: false, kind: "clarify", text: PAYMENT_LINK_TEXT.noAmount };
  // PL-1: with more than one number in the message, the amount is the one typed with ETH, never the model's pick.
  const esc = typed.replace(/\./g, "\\.");
  const numbers = new Set(userText.match(/(?<![\w.])\d+(?:\.\d+)?(?![\w.])/g) ?? []);
  if (numbers.size > 1 && !new RegExp(`(?<![\\w.])${esc}\\s*(?:eth|ether)\\b`, "i").test(userText)) {
    return { ok: false, kind: "clarify", text: PAYMENT_LINK_TEXT.noAmount };
  }
  const gwei = gweiOf(typed);
  if (gwei === null) return { ok: false, kind: "clarify", text: PAYMENT_LINK_TEXT.tooPrecise };
  if (gwei === 0n) return { ok: false, kind: "clarify", text: PAYMENT_LINK_TEXT.noAmount };
  if (gwei > MAX_GWEI) return { ok: false, kind: "clarify", text: PAYMENT_LINK_TEXT.tooLarge };

  const amount = typed.includes(".") ? typed.replace(/\.?0+$/, "") : typed;
  return {
    ok: true,
    request: { recipient: args.account.address, accountName: args.account.name, amount, chainId: 11155111, network: "Sepolia", asset: "ETH" },
    summary: `Payment request ready to sign: ${amount} ETH on Sepolia, paid into your active wallet (${args.account.name}).`,
  };
}
