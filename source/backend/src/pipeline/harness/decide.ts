/**
 * Step 8: the existing decider, wrapped, not edited (docs/tasks/harness-pipeline.md).
 *
 * Steps 3b to 6c already ended their own turns (fixed replies, clarify, plan mismatch, output leak).
 * Whatever reaches here goes through decide() with the security flags, the LLM's outcome and the
 * converted proposal, so the transfer and swap policy (always on) runs exactly as for the old agent.
 */
import type { SecurityConfig } from "../../security/switches";
import { decide, DeciderInput, type ActionProposal, type Decision } from "../orchestrator/decider";

export interface HarnessDecisionInput {
  cfg: SecurityConfig;
  /** The checked final text (as an answer) or the converted proposal. */
  proposal: ActionProposal | { kind: "answer"; text: string };
  toolOutputGuardBlocked?: boolean;
  alignmentBlocked?: boolean;
}

export function decideHarness(input: HarnessDecisionInput): Decision {
  const parsed = DeciderInput.safeParse({
    security: {
      promptGuardBlocked: false, // a blocked prompt never gets this far
      toolOutputGuardBlocked: input.toolOutputGuardBlocked ?? false,
      alignmentBlocked: input.alignmentBlocked ?? false,
    },
    llm: { attempts: 1, outputValid: true }, // repairs happened in the LLM loop
    proposal: input.proposal,
  });
  if (!parsed.success) {
    return {
      stage: "decider",
      action: "block",
      rule: "proposal.invalid",
      reason: parsed.error.issues[0]?.message ?? "The proposed action is invalid.",
      policy: { ran: false, violations: [] },
    };
  }
  return decide(parsed.data, input.cfg);
}
