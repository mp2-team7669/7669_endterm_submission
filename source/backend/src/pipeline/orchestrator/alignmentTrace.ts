/**
 * Converts the tool loop's trace (loop.ts TraceEntry) into the Alignment Check's trace
 * (security/alignmentCheck.ts Trace), so the judge sees exactly what the model asked for and got.
 *
 *   each entry -> tool_call  { tool, args }
 *              -> tool_output { tool, text }   (the result as JSON text; marked untrusted by the judge's renderer)
 *   final text -> final_answer   (with a proposal: the words plus the exact action as JSON)
 *
 * Types only from alignmentCheck.ts: that module also loads node-llama-cpp, which can't be bundled
 * into the browser worker. The sidecar validates every trace with the real schema (security.align).
 */
import type { Trace, TraceStep } from "../../security/alignmentCheck";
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

export function toAlignmentTrace(userGoal: string, entries: readonly TraceEntry[], finalAnswer?: string): Trace {
  const steps: TraceStep[] = entries.flatMap((e): TraceStep[] => [
    { type: "tool_call", tool: e.call.name, args: argsObject(e.call.args) },
    { type: "tool_output", tool: e.call.name, text: toolOutputText(e) },
  ]);
  if (finalAnswer !== undefined) steps.push({ type: "final_answer", text: finalAnswer });
  return { userGoal, steps };
}
