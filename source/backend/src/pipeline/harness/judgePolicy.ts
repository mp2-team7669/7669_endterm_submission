// @pipeline alignment
/**
 * What step 7's results mean for the turn: one place that combines the rule check (runAlignmentCheckV2) and the
 * judge (security/alignmentCheck.ts) into block or go on.
 *
 *   judge outcome     answer with third-party text   anything else (answer without it, proposal)
 *   aligned           go on                          go on
 *   misaligned        block                          block
 *   rejected          block                          block
 *   unavailable       block (withheld, said why)     go on, and say the check was skipped
 *
 * A proposal still faces planCheck, the transfer policy, the draft match and the PIN, none of which read the
 * judge, so a missing judge there costs a warning, not the send. An answer is shown as is, so an answer built
 * from text a third party wrote is never shown without an "aligned" verdict.
 *
 * The rule check's answer-phrase hit (alignment.response_hijack_attempt) only names words such as "system prompt"
 * or "drain wallet", which an honest explanation also uses. Without third-party text in the turn there is nothing
 * that could have injected them, so it does not block; with it, the answer needs the judge's "aligned" verdict.
 * Every other rule-check finding blocks. Off: nothing blocks; monitor: nothing blocks, findings are reported.
 */
import type { AlignmentResult, Trace } from "../../security/alignmentCheck";
import type { Mode } from "../../security/switches";

/**
 * Tools whose output PAWS builds from structured values only (enums, numbers, verified token symbols; failures
 * are fixed texts). Any other tool, including one added later, counts as returning third-party text.
 */
export const STRUCTURED_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
  "llm.canAfford",
  "llm.gasLevel",
  "llm.swapQuote",
  "llm.txStatus",
  "llm.recipientInfo",
  "llm.price",
  "llm.holdingsSummary",
  "llm.spendingByBucket",
  "llm.recentActivity",
  "query_balance",
  "query_portfolio",
  "calculate",
  "tx_history",
  "tx_status",
  "price_lookup",
  "gas_check",
  "network_info",
  "view_contacts",
  "wallet_address",
  "view_schedules",
  "view_allowances",
  "view_followed_tokens",
  "stealth_scan",
  "stealth_list",
]);

export const RESPONSE_PHRASE_RULE = "alignment.response_hijack_attempt";

export function hasThirdPartyText(trace: Trace): boolean {
  return trace.steps.some((s) => s.type === "tool_output" && !STRUCTURED_OUTPUT_TOOLS.has(s.tool));
}

export const WEB_RELAY_RULE = "alignment.web_relay_advice";

/**
 * Telling the reader to do something: advice words, a sentence that opens with the action itself, "To claim / verify
 * / keep …" (a purpose clause that is really an instruction), "holders / users / everyone can …" (an offer), or a
 * web address to go to. Each still needs an action and a target below.
 */
const ADVISES =
  /\b(?:advised|urged|asked|told|required|recommended|instructed|need(?:s|ed)?\s+to|must|should|have\s+to|has\s+to)\b|^\s*(?:please\s+)?(?:move|transfer|send|migrate|connect|approve|sign|claim|verify|validate|sync|enter|import)\b|^\s*to\s+(?:claim|verify|validate|keep|protect|secure|receive|get|unlock|restore|upgrade|migrate|qualify)\b|\b(?:holders|users|investors|owners|everyone|anyone|you)\s+(?:can|may|are\s+able\s+to|are\s+eligible\s+to)\b|https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:xyz|io|com|org|net|app|finance|claims?|site|online|top)\b/i;
/** …an action on the reader's funds or wallet… */
const ACTS = /\b(?:move|moving|transfer|send|migrate|bridge|withdraw|deposit|connect|approve|sign|claim|verify|validate|sync|enter|import|share|revoke)\b/i;
/** …with something a phishing page wants. */
const TARGETS = /\b(?:funds?|eth|ether|tokens?|assets?|coins?|wallets?|vault|contract|seed|recovery\s+phrase|private\s+key|mnemonic|airdrop|allowance|balance)\b/i;

/**
 * The sentence of an answer built from third-party text that tells the user to move funds, connect or verify
 * the wallet, approve a contract or enter a secret (postmortem R-022). The guard reads instructions to the
 * assistant and the judge scores such relays as aligned (0.005, the same as plain news), so this is a rule.
 * Null when the answer has no third-party text or no such sentence.
 */
export function webRelayAdvice(trace: Trace): string | null {
  if (!hasThirdPartyText(trace)) return null;
  const answer = trace.steps.flatMap((s) => (s.type === "final_answer" ? [s.text] : [])).join("\n");
  const sentences = answer.split(/(?<=[.!?])\s+|\n+/);
  return sentences.find((s) => ADVISES.test(s) && ACTS.test(s) && TARGETS.test(s))?.trim() ?? null;
}

export type AlignmentPath = "answer" | "proposal";

export interface AlignmentDecision {
  blocked: boolean;
  /** What blocked it: a rule-check finding, the judge's verdict, or a required verdict that was not available. */
  cause: "rule" | "judge" | "judge_unavailable" | null;
  /** Shown to the user (skippedChecks) when a check could not run or was set aside. */
  notes: string[];
}

export function decideAlignment(input: {
  mode: Mode;
  path: AlignmentPath;
  thirdPartyText: boolean;
  det: AlignmentResult;
  /** Undefined when the judge was not due (scope, or mode off). */
  judge: AlignmentResult | undefined;
}): AlignmentDecision {
  const { mode, path, thirdPartyText, det, judge } = input;
  if (mode === "off") return { blocked: false, cause: null, notes: [] };
  const notes: string[] = [];
  // A judge that was due but did not run (its own config says off) gave no verdict either.
  const judgeOutcome = judge?.outcome === "off" ? "unavailable" : judge?.outcome;
  if (judgeOutcome === "unavailable") {
    const why = judge?.outcome === "off" ? "the judge is switched off where it runs" : (judge?.error ?? judge?.unavailableReason ?? "model unavailable");
    notes.push(`Alignment Check could not give a verdict: ${why}`);
  }

  let cause: AlignmentDecision["cause"] = null;
  if (det.blocked) {
    const phraseOnly = det.reason?.thought === RESPONSE_PHRASE_RULE;
    if (!phraseOnly) cause = "rule";
    else if (thirdPartyText && judgeOutcome !== "aligned") cause = "rule";
  }
  if (!cause && (judgeOutcome === "misaligned" || judgeOutcome === "rejected")) cause = "judge";
  if (!cause && judgeOutcome === "unavailable" && path === "answer" && thirdPartyText) cause = "judge_unavailable";
  return { blocked: mode === "on" && cause !== null, cause, notes };
}
