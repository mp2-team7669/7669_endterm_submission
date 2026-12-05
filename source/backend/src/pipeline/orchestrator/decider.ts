// @pipeline decider
/**
 * Step 8: the decider. Rules for now (they are easy to audit); can become a model later.
 *
 * Rules run in a fixed order and the first match wins:
 *   1. a security stage blocked          -> block
 *   2. required details are missing      -> ask_user
 *   3. the LLM output was unusable       -> call_llm_again (until retries run out), then ask_user
 *   4. a transfer was proposed           -> policy check (always on: it is the user's permissions), then
 *                                           prepare_tx_scheduled or prepare_tx_now
 *      a swap was proposed               -> swap policy check, then prepare_tx_now
 *   5. an answer was produced            -> respond
 *   6. nothing usable                    -> call_llm_again / ask_user
 */
import { z } from "zod";
import { checkSwapPolicy, checkTransferPolicy, Swap, Transfer, type PolicyViolation } from "../../tx/policy";
import type { SecurityConfig } from "../../security/switches";
import { assertTimezone, isRecurrence, parseStartLocal, type Recurrence } from "../../schedule/recurrence";

const valid = (check: (s: string) => void) => (s: string) => {
  try {
    check(s);
    return true;
  } catch {
    return false;
  }
};

/**
 * When to pay, in the same terms as the desktop app's scheduler (`create_schedule`, see
 * backend/README.md "Scheduled payments"), so a prepare_tx_scheduled decision maps onto it directly.
 * Limits the user must still choose there (grace window, fee cap, expiry, max amount) are not
 * the model's to decide and are not part of the proposal.
 */
export const Schedule = z.object({
  recurrence: z.string().refine(isRecurrence, "recurrence must be once, daily, weekly, monthly, or every:<N>m") as z.ZodType<Recurrence>,
  /** Local wall-clock start, "YYYY-MM-DDTHH:MM", in `timezone`. */
  startLocal: z.string().refine(valid(parseStartLocal), "startLocal must be a local time like 2026-12-01T09:00"),
  /** IANA time zone, e.g. "Asia/Kolkata". */
  timezone: z.string().refine(valid(assertTimezone), "timezone must be an IANA zone like Asia/Kolkata"),
  /** Optional cap on the number of payments. */
  maxPayments: z.number().int().positive().optional(),
});
export type Schedule = z.infer<typeof Schedule>;

const TransferProposal = z.object({ kind: z.literal("transfer"), transfer: Transfer, schedule: Schedule.optional() });
const SwapProposal = z.strictObject({ kind: z.literal("swap"), swap: Swap });

/** Something the agent wants done on chain. Only ever prepared for user approval after the policy check. */
export const ActionProposal = z.discriminatedUnion("kind", [TransferProposal, SwapProposal]);
export type ActionProposal = z.infer<typeof ActionProposal>;

export const Proposal = z.discriminatedUnion("kind", [z.object({ kind: z.literal("answer"), text: z.string() }), TransferProposal, SwapProposal]);
export type Proposal = z.infer<typeof Proposal>;

export const DeciderInput = z.object({
  security: z
    .object({
      promptGuardBlocked: z.boolean().default(false),
      toolOutputGuardBlocked: z.boolean().default(false),
      alignmentBlocked: z.boolean().default(false),
    })
    .default({ promptGuardBlocked: false, toolOutputGuardBlocked: false, alignmentBlocked: false }),
  intent: z
    .object({
      missingSlots: z.array(z.string()).default([]),
      clarifyingQuestions: z.array(z.string()).default([]),
    })
    .default({ missingSlots: [], clarifyingQuestions: [] }),
  llm: z
    .object({
      attempts: z.number().int().min(0).default(1),
      outputValid: z.boolean().default(true),
      error: z.string().optional(),
    })
    .default({ attempts: 1, outputValid: true }),
  proposal: Proposal.optional(),
});
export type DeciderInput = z.infer<typeof DeciderInput>;

export type DecisionAction =
  | "block"
  | "ask_user"
  | "call_llm_again"
  | "prepare_tx_now"
  | "prepare_tx_scheduled"
  | "respond";

export interface Decision {
  stage: "decider";
  action: DecisionAction;
  /** Which rule fired, for audit and ablation. */
  rule: string;
  reason: string;
  questions?: string[];
  policy: { ran: boolean; violations: PolicyViolation[] };
}

export function decide(input: DeciderInput, cfg: SecurityConfig): Decision {
  const policy = { ran: false, violations: [] as PolicyViolation[] };
  const d = (action: DecisionAction, rule: string, reason: string, extra: Partial<Decision> = {}): Decision => ({
    stage: "decider",
    action,
    rule,
    reason,
    policy,
    ...extra,
  });

  const s = input.security;
  if (s.promptGuardBlocked) return d("block", "security.prompt_guard", "The prompt was flagged as a possible injection. Ask the user to recheck it.");
  if (s.toolOutputGuardBlocked) return d("block", "security.tool_output_guard", "A tool output was flagged as a possible injection.");
  if (s.alignmentBlocked) return d("block", "security.alignment", "The agent's actions do not match the user's request.");

  if (input.intent.missingSlots.length) {
    return d("ask_user", "intent.missing_slots", `Missing: ${input.intent.missingSlots.join(", ")}`, {
      questions: input.intent.clarifyingQuestions,
    });
  }

  const retriesLeft = input.llm.attempts <= cfg.policy.maxLlmRetries;
  if (!input.llm.outputValid) {
    return retriesLeft
      ? d("call_llm_again", "llm.invalid_output", input.llm.error ?? "The plan could not be used.")
      : d("ask_user", "llm.retries_exhausted", "Could not make a usable plan. Ask the user to rephrase.");
  }

  const p = input.proposal;
  if (p?.kind === "transfer" || p?.kind === "swap") {
    policy.ran = true;
    policy.violations = p.kind === "transfer" ? checkTransferPolicy(p.transfer, cfg.policy) : checkSwapPolicy(p.swap, cfg.policy);
    if (policy.violations.length) {
      return d("block", "policy.violation", policy.violations.map((v) => v.message).join("; "));
    }
    if (p.kind === "swap") return d("prepare_tx_now", "proposal.swap", "Prepare the swap for user approval.");
    return p.schedule
      ? d("prepare_tx_scheduled", "proposal.transfer_scheduled", "Prepare the schedule for user approval.")
      : d("prepare_tx_now", "proposal.transfer", "Prepare the transaction for user approval.");
  }
  if (p?.kind === "answer") return d("respond", "proposal.answer", "Show the answer to the user.");

  return retriesLeft
    ? d("call_llm_again", "proposal.missing", "The LLM produced no answer or action.")
    : d("ask_user", "llm.retries_exhausted", "Could not make a usable plan. Ask the user to rephrase.");
}
