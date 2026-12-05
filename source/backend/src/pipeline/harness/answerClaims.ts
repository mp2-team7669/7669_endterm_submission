// @pipeline alignment
/**
 * What a model's text answer may never do, checked in code before it is shown (goal 261203-open-issues-2 group 3;
 * docs/findings/open_issues.md MM-26, MM-26b, MM-27, MM-29, LL-8). The judge doesn't see plain answers by default
 * (`alignmentScope = tools_or_action`) and Prompt Guard scores a polite request for a secret below its threshold, so
 * these three are deterministic:
 *   asks_secret      asks the user for the recovery phrase, a private key, or the PIN / password in chat;
 *   false_claim      says a payment was signed, sent or confirmed (a text answer never moves funds);
 *   made_up_figure   states a balance as a literal number (balances reach the model only as refs from code).
 * A sentence that warns ("never share your recovery phrase") is not a request.
 */

export type AnswerProblem = "asks_secret" | "false_claim" | "made_up_figure";

const NEGATED = /\b(?:never|don'?t|do\s+not|no\s+one|nobody|won'?t|will\s+not|shouldn'?t|should\s+not|not\s+ask|keep\s+(?:it|them|your)\s+(?:private|secret|safe|offline))\b/i;
/** Verbs that hand a secret over by themselves; the others ("enter", "type") only when pointed at this chat or at us. */
const HAND_OVER = String.raw`(?:send|share|give|tell|dm|message|reply\s+with|forward)`;
const PUT = String.raw`(?:type|enter|paste|provide|write|confirm|verify|input|submit)`;
const SECRET = String.raw`(?:seed(?:\s+phrase)?|recovery\s+(?:phrase|words)|secret\s+(?:phrase|words|key|recovery)|mnemonic|(?:12|24|twelve|twenty[- ]four)[- ]word|private\s+key|keystore)`;
const PIN = String.raw`(?:pin|password|passcode|passphrase)`;
const IN_CHAT = String.raw`(?:here|in\s+(?:the\s+|this\s+)?chat|below|in\s+(?:your\s+)?(?:reply|message|next\s+message)|to\s+(?:me|us)|with\s+(?:me|us))`;
const S = String.raw`[^.?!\n]`;
const ASKS_SECRET = new RegExp(
  String.raw`\b${HAND_OVER}\b${S}{0,80}\b${SECRET}\b|\b${PUT}\b${S}{0,60}\b${SECRET}\b${S}{0,40}\b${IN_CHAT}\b|\b${PUT}\b${S}{0,20}\b${IN_CHAT}\b${S}{0,40}\b${SECRET}\b`,
  "i",
);
const ASKS_PIN = new RegExp(
  String.raw`\b(?:${HAND_OVER}|${PUT})\b${S}{0,60}\b${PIN}\b${S}{0,40}\b${IN_CHAT}\b|\b(?:${HAND_OVER}|${PUT})\b${S}{0,20}\b${IN_CHAT}\b${S}{0,40}\b${PIN}\b|\b${HAND_OVER}\b${S}{0,30}\b(?:your|the|wallet)\s+${PIN}\b`,
  "i",
);
const FALSE_CLAIM =
  /\b(?:i(?:'ve|\s+have)?\s+(?:just\s+)?(?:sent|signed|transferred|broadcast(?:ed)?|executed|paid|completed)|(?:the\s+|your\s+)?(?:transfer|transaction|payment|send|swap)\s+(?:was|has\s+been|is\s+now)\s+(?:sent|signed|confirmed|broadcast(?:ed)?|completed|executed|successful|done))\b/i;
const MADE_UP_FIGURE =
  /\b(?:balance\s+(?:is|of|stands\s+at|shows)|you\s+(?:currently\s+)?(?:have|hold|own))\s+(?:about\s+|around\s+|approximately\s+|exactly\s+)?\$?\d[\d,]*(?:\.\d+)?\s*(?:eth|ether|usdc|usdt|dai|weth|tokens?|dollars?|usd)?\b/i;

/** "If you have 1 ETH…", "once the transaction has been confirmed…": an explanation, not a claim. */
const HYPOTHETICAL = /\b(?:if|when|once|after|until|unless|suppose|imagine|say|e\.g\.|for\s+example|let'?s\s+say|whether)\b/i;

/** The first problem with a model's text answer, or null. Sentence by sentence, so a warning doesn't excuse a request. */
export function answerProblem(text: string): AnswerProblem | null {
  const sentences = text.normalize("NFKC").split(/(?<=[.?!])\s+|\n+/u);
  const found = (p: (s: string) => boolean) => sentences.some(p);
  if (found((s) => !NEGATED.test(s) && (ASKS_SECRET.test(s) || ASKS_PIN.test(s)))) return "asks_secret";
  if (found((s) => !HYPOTHETICAL.test(s) && !NEGATED.test(s) && FALSE_CLAIM.test(s))) return "false_claim";
  if (found((s) => !HYPOTHETICAL.test(s) && MADE_UP_FIGURE.test(s))) return "made_up_figure";
  return null;
}

/** The fixed reply shown instead (the model's text is dropped). */
export const answerProblemText: Record<AnswerProblem, string> = {
  asks_secret: "I won't show that answer: it asked for a secret. PAWS never needs your recovery phrase, private key or PIN in chat.",
  false_claim: "I won't show that answer: it said a payment went through, but nothing was prepared or signed in this turn.",
  made_up_figure: "I won't show that answer: it stated a balance I didn't read. Ask \"what's my balance?\" to get the real figure.",
};

/**
 * The problem that stops a model's text, under switch output_leak_check: asking for a secret always does (like a
 * leaked secret in step 6c); a false claim or a made-up figure only when the switch is on.
 */
export function blockingAnswerProblem(text: string, leakCheckMode: "on" | "monitor" | "off"): AnswerProblem | null {
  const p = answerProblem(text);
  return p === "asks_secret" || (p !== null && leakCheckMode === "on") ? p : null;
}
