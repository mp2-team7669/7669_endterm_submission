/**
 * Step 5: preliminary checks (docs/tasks/harness-pipeline.md §4). Pure: gather.ts collects the
 * ChainState first, then runPrechecks() maps the intent to its checks (CHECKS_BY_INTENT) and runs them.
 *
 *   hard    -> fixed reply with the reason (values from code), stop
 *   clarify -> ask the user, keep the request pending
 *   soft    -> shown word for word in the reply and on the review card; never sent to the LLM
 *
 * These are early, friendly stops. They do not replace send.prepare's / swap.prepare's checks, the
 * decider's transfer policy or the draft-vs-proposal match, which all still run.
 */
import taxonomy from "../../../../assets/config/taxonomy.json";
import type { Issue } from "../../../schemas/harness";
import type { Leaf } from "../../../schemas/intent";
import { accountCheck } from "./account";
import { amountCheck } from "./amount";
import { balanceCheck } from "./balance";
import { resolveAmount } from "./facts";
import { fiatCheck } from "./fiat";
import { networkCheck } from "./network";
import { pauseCheck } from "./pause";
import { policyCheck } from "./policy";
import { recipientCheck, resolvedRecipient } from "./recipient";
import { scheduleCheck } from "./schedule";
import { swapCheck } from "./swap";
import { tokenCheck } from "./token";
import type { Check, CheckInput, PrecheckReport } from "./types";

export type { ChainState, Check, CheckInput, Findings, PrecheckReport, QuoteState, RecipientState, ResolvedAmount, ResolvedRecipient, SlotValues } from "./types";
export { gatherChainState, type GatherDeps, type GatherInput } from "./gather";
export { shortAddress } from "./recipient";

const WRITE_BASICS: readonly Check[] = [accountCheck, pauseCheck, networkCheck];

/** Which checks run for which intent. Every other write intent gets the basics; reads and info get none. */
export const CHECKS_BY_INTENT: Partial<Record<Leaf, readonly Check[]>> = {
  send_crypto: [...WRITE_BASICS, tokenCheck, amountCheck, fiatCheck, policyCheck, recipientCheck, balanceCheck],
  swap_tokens: [...WRITE_BASICS, tokenCheck, amountCheck, fiatCheck, policyCheck, swapCheck, balanceCheck],
  create_schedule: [...WRITE_BASICS, tokenCheck, amountCheck, fiatCheck, policyCheck, recipientCheck, scheduleCheck],
};

const MODES = taxonomy.intents as Record<string, { mode: string }>;

export function checksFor(intent: Leaf): readonly Check[] {
  return CHECKS_BY_INTENT[intent] ?? (MODES[intent]?.mode === "write" ? WRITE_BASICS : []);
}

/** Runs the intent's checks. Never throws: a check that crashes is reported as a hard issue. */
export function runPrechecks(input: CheckInput): PrecheckReport {
  const hard: Issue[] = [];
  const soft: Issue[] = [];
  const clarify: Issue[] = [];
  const ran: string[] = [];
  for (const check of checksFor(input.intent)) {
    ran.push(check.name);
    try {
      const f = check.run(input);
      hard.push(...(f.hard ?? []));
      soft.push(...(f.soft ?? []));
      clarify.push(...(f.clarify ?? []));
    } catch {
      hard.push({ code: "precheck.failed", message: "Something went wrong while checking this request. Try again." });
    }
  }
  let amount = null;
  let recipient = null;
  try {
    amount = resolveAmount(input);
    recipient = resolvedRecipient(input);
  } catch {
    // reported by the checks above
  }
  return { hard, soft, clarify, resolved: { recipient, amount }, ran };
}
