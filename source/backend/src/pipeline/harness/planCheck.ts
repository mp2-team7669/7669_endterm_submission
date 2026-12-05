/**
 * Step 6b: plan <-> slot check (docs/tasks/harness-pipeline.md; switch plan_slot_check).
 *
 *   1. resolve the proposal's refs from the CURRENT request's slots only (EntityVault.resolve)
 *   2. every action field must name the slot it belongs to: to -> recipient, amount -> amount,
 *      token(s) -> token / from_token / to_token, schedule fields -> their slots. A ref to another
 *      slot (the model swapping recipient and amount, or the two swap tokens) is a mismatch.
 *   3. the action must fit the intent (send_crypto -> transfer, swap_tokens -> swap, create_schedule -> schedule)
 *   4. any difference -> block "plan.slot_mismatch". Never retried, never explained to the model.
 *
 * Then the plan becomes the EXISTING ActionProposal shape, with values from code: the recipient
 * address resolved by the prechecks (step 5), the amount (converted from fiat by code if needed),
 * the chain from config. So the existing decider and prepareDraft run unchanged.
 */
import { ACTION_INTENT, SLOT_REF, type ProposalPlan } from "../../schemas/harness";
import { parseRecurrenceText, parseStartLocal } from "../../schedule/recurrence";
import { getToken } from "../../swap/aggregator";
import type { Leaf } from "../../schemas/intent";
import type { ActionProposal, Schedule } from "../orchestrator/decider";
import type { EntityVault } from "./entities";
import type { PrecheckReport } from "./prechecks/types";

/** Slippage for swaps from chat: the same as the app's Swap screen (SwapFlow REAL_SLIPPAGE_BPS). */
export const CHAT_SLIPPAGE_BPS = 50;
export const SEPOLIA_CHAIN_ID = 11155111;

/** Which slots each proposal field may name. */
const FIELD_SLOTS: Record<string, readonly string[]> = {
  to: ["recipient", "recipient_name"],
  amount: ["amount"],
  token: ["token"],
  from_token: ["from_token"],
  to_token: ["to_token"],
  recurrence: ["recurrence"],
  start_time: ["start_time"],
};

export type PlanCheckResult =
  | { ok: true; proposal: ActionProposal }
  | { ok: false; rule: "plan.slot_mismatch"; detail: string }
  /** The plan is fine but the app can't do it from chat (e.g. a token send). Not a security finding. */
  | { ok: false; rule: "plan.unsupported"; detail: string };

export interface PlanCheckInput {
  plan: ProposalPlan;
  intent: Leaf;
  vault: EntityVault;
  /** The current request's slot values. */
  slots: Readonly<Record<string, { value: string }>>;
  /** What step 5 resolved (recipient address, converted amount). */
  resolved: PrecheckReport["resolved"];
  /** IANA zone for a schedule's start time. */
  timezone?: string;
}

type Mismatch = { ok: false; rule: "plan.slot_mismatch"; detail: string };
const mismatch = (detail: string): Mismatch => ({ ok: false, rule: "plan.slot_mismatch", detail });

/** Steps 1-3. Returns the slot each field named, or a mismatch. */
export function checkRefs(input: Pick<PlanCheckInput, "plan" | "intent" | "vault" | "slots">): { ok: true; fields: Record<string, string> } | Mismatch {
  const { plan } = input;
  if (ACTION_INTENT[plan.action] !== input.intent) return mismatch(`action ${plan.action} does not fit intent ${input.intent}`);
  const fields: Record<string, string> = {};
  for (const [field, ref] of Object.entries(plan.args)) {
    if (typeof ref !== "string") continue;
    const m = SLOT_REF.exec(ref);
    if (!m) return mismatch(`${field} is not a slot reference`);
    const slot = m[1]!;
    if (!(FIELD_SLOTS[field] ?? []).includes(slot)) return mismatch(`${field} names the ${slot} slot`);
    if (input.vault.resolve(ref) === null || !Object.hasOwn(input.slots, slot)) return mismatch(`${field} refers to a slot of no current request`);
    fields[field] = slot;
  }
  return { ok: true, fields };
}

const sameSymbol = (a: string | undefined, b: string) => (a ?? "").trim().toUpperCase() === b.trim().toUpperCase();

/** Steps 1-4 and the conversion to the existing proposal shape. */
export function planCheck(input: PlanCheckInput): PlanCheckResult {
  const refs = checkRefs(input);
  if (!refs.ok) return refs;
  const { plan, slots, resolved } = input;
  const value = (slot: string) => slots[slot]?.value;

  if (plan.action === "swap") {
    const from = value("from_token");
    const to = value("to_token");
    const amount = resolved.amount;
    if (!from || !to || !amount) return mismatch("swap fields are missing");
    if (!sameSymbol(amount.token, from)) return mismatch("the amount is not in the token being paid");
    return {
      ok: true,
      proposal: {
        kind: "swap",
        swap: { tokenIn: from.toUpperCase(), tokenOut: to.toUpperCase(), amountIn: amount.value, slippageBps: CHAT_SLIPPAGE_BPS, chainId: SEPOLIA_CHAIN_ID },
      },
    };
  }

  // transfer and schedule
  const recipient = resolved.recipient;
  const amount = resolved.amount;
  const token = value("token");
  if (!recipient || !amount || !token) return mismatch("transfer fields are missing");
  if (!sameSymbol(amount.token, token)) return mismatch("the amount is not in the token being sent");
  const tokSym = token.toUpperCase();
  if (tokSym !== "ETH" && !getToken(tokSym)) return { ok: false, rule: "plan.unsupported", detail: `token '${token}' is not supported` };
  const transfer = { to: recipient.address, value: amount.value, ...(tokSym !== "ETH" ? { token: tokSym } : {}), chainId: SEPOLIA_CHAIN_ID, data: "0x" };
  if (plan.action === "transfer") return { ok: true, proposal: { kind: "transfer", transfer } };

  const schedule = scheduleFrom(value("recurrence"), value("start_time"), input.timezone);
  return { ok: true, proposal: { kind: "transfer", transfer, ...(schedule ? { schedule } : {}) } };
}

/** The decider's Schedule from the user's words, when they fit its shape; the form asks for the rest. */
function scheduleFrom(recurrence: string | undefined, start: string | undefined, timezone: string | undefined): Schedule | undefined {
  const rec = recurrence ? parseRecurrenceText(recurrence) : "once";
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[ t](\d{2}:\d{2}))?$/i.exec((start ?? "").trim());
  if (!rec || !iso || !timezone) return undefined;
  const startLocal = `${iso[1]}T${iso[2] ?? "09:00"}`;
  try {
    parseStartLocal(startLocal);
  } catch {
    return undefined;
  }
  return { recurrence: rec, startLocal, timezone };
}
