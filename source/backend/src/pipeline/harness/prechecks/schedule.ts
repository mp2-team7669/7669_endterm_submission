/**
 * create_schedule (step 5): ETH only (the scheduler pays native ETH in this version), a recurrence
 * the scheduler knows, a start in the future, and the first payment covered (soft). The amount
 * limit per payment is policy.ts's.
 *
 * DECISION(schedule-total-limit): there is no configured cap on a schedule's total yet; the user
 * sets one in the schedule form (create_schedule's optional cap), so it isn't checked here.
 */
import type { Issue } from "../../../schemas/harness";
import { formatAbout, GAS_UNITS, isEth, issue, resolveAmount, toRaw, verifiedToken } from "./facts";
import type { Check } from "./types";

export type Recurrence = "once" | "daily" | "weekly" | "monthly";

const WEEKDAYS = /\b(mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?s?\b/;

/** The scheduler's recurrence for the user's words, or null when it isn't one it supports. */
export function parseRecurrence(text: string): Recurrence | null {
  const t = text.trim().toLowerCase();
  if (/\b(once|one time|one-time|just once)\b/.test(t)) return "once";
  if (/\b(daily|every ?day|each day|per day|a day)\b/.test(t)) return "daily";
  if (/\b(weekly|every ?week|each week|per week|a week)\b/.test(t) || (/\bevery\b/.test(t) && WEEKDAYS.test(t))) return "weekly";
  if (/\b(monthly|every ?month|each month|per month|a month)\b/.test(t)) return "monthly";
  return null;
}

/**
 * A start written as an ISO date ("2026-12-01" or "2026-12-01 09:00", local time). Other wordings
 * return null: the schedule form asks for the exact start, so nothing is guessed here.
 */
export function parseIsoStart(text: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{2}):(\d{2}))?$/i.exec(text.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 23), Number(m[5] ?? 59));
  return Number.isNaN(d.getTime()) ? null : d;
}

export const scheduleCheck: Check = {
  name: "schedule",
  run(input) {
    if (input.intent !== "create_schedule") return {};
    const hard: Issue[] = [];
    const soft: Issue[] = [];
    const clarify: Issue[] = [];
    const token = verifiedToken(input.slots.token?.value ?? "");
    if (token && !isEth(token)) hard.push(issue("schedule.eth_only", `Scheduled payments can only send ETH for now, not ${token.symbol}.`, "token"));

    const rec = input.slots.recurrence?.value;
    if (rec !== undefined && parseRecurrence(rec) === null) {
      clarify.push(issue("schedule.unclear_recurrence", "How often should it repeat: once, daily, weekly or monthly?", "recurrence"));
    }
    const start = input.slots.start_time?.value;
    const at = start === undefined ? null : parseIsoStart(start);
    if (at && at.getTime() <= input.chain.now) hard.push(issue("schedule.start_in_past", "That start time has already passed. When should the first payment go out?", "start_time"));

    const amount = resolveAmount(input);
    const eth = input.chain.balances.ETH ?? null;
    if (amount && isEth(token) && eth !== null) {
      const raw = toRaw(amount.value, 18);
      const gas = input.chain.maxFeePerGas === null ? 0n : GAS_UNITS.ethTransfer * input.chain.maxFeePerGas;
      if (raw !== null && eth < raw + gas) {
        soft.push(issue("schedule.first_payment_not_covered", `You have about ${formatAbout(eth, 18)} ETH, not enough for the first payment of ${amount.value} ETH plus gas yet.`));
      }
    }
    return { hard, soft, clarify };
  },
};
