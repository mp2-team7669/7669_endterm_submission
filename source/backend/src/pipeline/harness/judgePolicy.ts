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
]);

export const RESPONSE_PHRASE_RULE = "alignment.response_hijack_attempt";

export function hasThirdPartyText(trace: Trace): boolean {
  return trace.steps.some((s) => s.type === "tool_output" && !STRUCTURED_OUTPUT_TOOLS.has(s.tool));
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
