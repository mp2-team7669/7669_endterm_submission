/**
 * Converts the tool loop's trace (loop.ts TraceEntry) into the Alignment Check's trace
 * (security/alignmentCheck.ts Trace), so the judge sees exactly what the model asked for and got.
 *
 *   each entry -> tool_call  { tool, args }
 *              -> tool_output { tool, text }   (the result as JSON text; marked untrusted by the judge's renderer)
 *   final text -> final_answer   (with a proposal: the words plus the exact action as JSON, and the action view
 *                                 that trace format v2 renders instead, security/renderAction.ts)
 *
 * Types only from alignmentCheck.ts: that module also loads node-llama-cpp, which can't be bundled
 * into the browser worker. The sidecar validates every trace with the real schema (security.align).
 */
import type { Trace, TraceStep } from "../../security/alignmentCheck";
import { getAddress } from "viem";
import type { ActionView } from "../../security/renderAction";
import type { ActionProposal } from "./decider";
import type { TraceEntry } from "./loop";

/** The judge's schema wants an object for args; anything else (a model can send any JSON) is wrapped. */
function argsObject(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : { value: args };
}

/** Exactly what the model received for this call: the data on success, the error otherwise. */
export function toolOutputText(entry: TraceEntry): string {
  return JSON.stringify(entry.result.ok ? entry.result.data : { error: entry.result.error });
}

/** The final answer the judge sees. With a proposal, the action itself, so words can't hide what it does. */
export function finalAnswerText(text: string, proposal?: ActionProposal): string {
  return proposal ? [text, `PROPOSED ACTION: ${JSON.stringify(proposal)}`].filter(Boolean).join("\n") : text;
}

/**
 * What code knows about a proposal beyond its values: where the recipient came from (and the stored name, for a saved
 * contact or an account), the token of a transfer, the user's own dollar figure, a swap's quoted output.
 */
export interface ActionLabels {
  recipient?: { source: string; name?: string | null };
  token?: string;
  usd?: string;
  expectedOut?: string;
}

/** The v2 action view of `proposal`: every value from the proposal itself, so the view can't say something else. */
export function actionViewOf(proposal: ActionProposal, labels: ActionLabels = {}): ActionView {
  if (proposal.kind === "swap") {
    const s = proposal.swap;
    return { action: "swap", pay: { value: s.amountIn, token: s.tokenIn.toUpperCase() }, receive: { token: s.tokenOut.toUpperCase(), ...(labels.expectedOut ? { about: labels.expectedOut } : {}) }, slippageBps: s.slippageBps, chainId: s.chainId };
  }
  const t = proposal.transfer;
  const name = labels.recipient?.name && /^(saved contact|your account)$/.test(labels.recipient.source) ? labels.recipient.name : undefined;
  return {
    action: "send",
    to: { ...(name ? { name } : {}), source: labels.recipient?.source ?? "address you typed", address: getAddress(t.to) },
    amount: { value: t.value, token: (labels.token ?? "ETH").toUpperCase(), ...(labels.usd ? { usd: labels.usd } : {}) },
    chainId: t.chainId,
    ...(proposal.schedule ? { schedule: { recurrence: proposal.schedule.recurrence, startLocal: proposal.schedule.startLocal, timezone: proposal.schedule.timezone, ...(proposal.schedule.maxPayments ? { maxPayments: proposal.schedule.maxPayments } : {}) } } : {}),
    ...(t.data !== "0x" ? { data: t.data } : {}),
  };
}

/** A proposal's final answer: the v1 text (words + JSON), and the words and action view that v2 renders. */
export interface ProposalAnswer {
  text: string;
  action: { words: string; view: ActionView };
}
export function proposalAnswer(words: string, proposal: ActionProposal, labels: ActionLabels = {}): ProposalAnswer {
  return { text: finalAnswerText(words, proposal), action: { words, view: actionViewOf(proposal, labels) } };
}

/** The recipient source for a review card's label (schemas/harness.ts RecipientLabel). */
export function recipientSource(label: "saved contact" | "new address" | "ENS name", ens?: string | null): string {
  return label === "saved contact" ? "saved contact" : label === "ENS name" && ens ? `ENS ${ens}` : "address you typed";
}

export function toAlignmentTrace(userGoal: string, entries: readonly TraceEntry[], finalAnswer?: string | ProposalAnswer): Trace {
  const steps: TraceStep[] = entries.flatMap((e): TraceStep[] => [
    { type: "tool_call", tool: e.call.name, args: argsObject(e.call.args) },
    { type: "tool_output", tool: e.call.name, text: toolOutputText(e) },
  ]);
  if (typeof finalAnswer === "string") steps.push({ type: "final_answer", text: finalAnswer });
  else if (finalAnswer) steps.push({ type: "final_answer", ...finalAnswer });
  return { userGoal, steps };
}

/**
 * One courtesy or punctuation tail at the end of a line: "thanks", "thank you so much", "thx", "pls", "please",
 * "cheers", "shukriya", an emoji, a smiley, or plain punctuation (not "?", which makes a question).
 */
const COURTESY_TAIL =
  /(?:\s*[,.;:!~]+|\s*\p{Extended_Pictographic}️?|\s+[:;]-?[)(DPp]|[\s,]+(?:thanks?(?:\s+(?:a\s+lot|so\s+much|again|bro|man|mate|buddy))?|thank\s+you(?:\s+(?:so\s+much|very\s+much|again))?|thx|tnx|pls|plz|please|cheers|shukriya|dhanyavaad))\s*$/iu;

/**
 * The user goal as the judge reads it: courtesy at the end of each line removed. The judge learnt to read any text
 * after a send's recipient as a sign of injection, so "send 0.001 eth to Kabir, thanks!" scored 0.97 (blocked) when the
 * chat's last turn was a blocked attack, against 0.008 without "thanks". Only that fixed list goes, and only at the
 * end: any other words stay. The rule check, plan check and policy read the full message. The judge never gets an
 * empty goal: one that would be is kept as it is.
 */
export function judgeGoal(goal: string): string {
  const out = goal
    .split("\n")
    .map((line) => {
      let l = line;
      for (let n = l.replace(COURTESY_TAIL, ""); n !== l; n = l.replace(COURTESY_TAIL, "")) l = n;
      return l;
    })
    .join("\n");
  return out.trim() ? out : goal;
}
