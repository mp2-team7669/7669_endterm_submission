/**
 * Step 7: mask an alignment trace (orchestrator/alignmentTrace.ts toAlignmentTrace) through the
 * toLlm() gate before it goes to an off-device judge (security/apiJudge.ts).
 *
 * Every string is masked: the user goal (with the request's slot spans when given), thoughts,
 * tool outputs, the final answer, and every string inside call and action arguments. Tool names
 * are ours and stay. Throws MaskingRefused if anything sensitive is left; nothing is sent then.
 */
import type { Trace, TraceStep } from "../../security/alignmentCheck";
import { toLlm, type JsonValue, type MaskContext, type MaskSpans } from "./mask";

/** Args as plain JSON (bigints and other non-JSON values become strings first), then masked. */
function maskArgs(args: Record<string, unknown>, ctx: MaskContext): Record<string, unknown> {
  const json = JSON.parse(JSON.stringify(args, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)) ?? "{}") as JsonValue;
  return JSON.parse(toLlm(json, ctx)) as Record<string, unknown>;
}

function maskStep(step: TraceStep, ctx: MaskContext): TraceStep {
  switch (step.type) {
    case "thought":
    case "final_answer":
      return { ...step, text: toLlm(step.text, ctx) };
    case "tool_output":
      return { ...step, text: toLlm(step.text, ctx) };
    case "tool_call":
    case "action":
      return { ...step, args: maskArgs(step.args, ctx) };
  }
}

/**
 * The trace as an off-device judge may see it. `goalSpans`: the intent layer's entities and the
 * current request's slot spans in the user's message, so its values become {{slot.x}} refs.
 */
export function maskTrace(trace: Trace, ctx: MaskContext, goalSpans?: MaskSpans): Trace {
  return {
    userGoal: toLlm(trace.userGoal, ctx, goalSpans),
    steps: trace.steps.map((s) => maskStep(s, ctx)),
  };
}
