/**
 * What the schedule screens show, made from the real schedules (api.ts). Native Sepolia ETH only,
 * as the backend supports. Pure mapping, no IPC.
 */
import { formatUnits } from "@paws/core/chain";
import type { OccurrenceView, ScheduleView } from "./api";

/** One upcoming (active or paused) or stopped (blocked) schedule. */
export interface ScheduledPayment {
  id: string;
  title: string;
  /** Exact ETH, e.g. "0.001". */
  amount: string;
  token: "ETH";
  /** After the amount: "every month · 2 of 6 paid". */
  recurrence: string;
  /** "1 Dec, 09:00", or why there's no next payment. */
  nextLabel: string;
  paused: boolean;
  /** Blocked by the app (e.g. the authorization ran out): no payments run. Shows the reason. */
  blocked: string | null;
}

/** A payment that already ran, or should have. */
export interface PastPayment {
  id: string;
  title: string;
  date: string;
  token: "ETH";
  amount: string;
  /** Sent and confirmed; sent, waiting; or it didn't go out (failed / missed / skipped). */
  outcome: "completed" | "sending" | "not_sent";
  /** Why it didn't go out, from the scheduler. */
  reason: string | null;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const when = (ms: number) => new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const EVERY: Record<ScheduleView["recurrence"], string> = { once: "once", daily: "every day", weekly: "every week", monthly: "every month" };

const titleOf = (s: ScheduleView) => s.label ?? `To ${short(s.recipient)}`;
const ethOf = (s: ScheduleView) => formatUnits(BigInt(s.amountWei), 18);

/** Schedules still shown as upcoming: everything except completed and cancelled ones. */
export function toPayment(s: ScheduleView): ScheduledPayment | null {
  if (s.status === "completed" || s.status === "cancelled") return null;
  const { maxPayments, paymentsUsed } = s.authorization;
  const progress = maxPayments !== null && maxPayments > 1 ? ` · ${paymentsUsed} of ${maxPayments} paid` : "";
  const blocked = s.status === "blocked" ? (s.statusReason ?? "Stopped by the app.") : null;
  return {
    id: s.id,
    title: titleOf(s),
    amount: ethOf(s),
    token: "ETH",
    recurrence: `${EVERY[s.recurrence]} to ${short(s.recipient)}${progress}`,
    nextLabel: s.nextRunAt !== null ? when(s.nextRunAt) : "none",
    paused: s.status === "paused",
    blocked,
  };
}

/** Occurrences that are history (not still waiting to run). */
const HISTORY: Record<string, PastPayment["outcome"]> = {
  confirmed: "completed",
  submitted: "sending",
  executing: "sending",
  failed: "not_sent",
  missed: "not_sent",
  skipped: "not_sent",
  dismissed: "not_sent",
  needs_review: "not_sent",
};

export function toPast(s: ScheduleView, o: OccurrenceView): PastPayment | null {
  const outcome = HISTORY[o.status];
  if (!outcome) return null;
  return { id: o.id, title: titleOf(s), date: when(o.scheduledFor), token: "ETH", amount: ethOf(s), outcome, reason: o.reason };
}

/** "0.001 ETH every month to 0x12ab…cdef" (the home screen card's line). */
export function describePayment(p: ScheduledPayment): string {
  return `${p.amount} ${p.token} ${p.recurrence}${p.paused ? " · paused" : ""}${p.blocked ? " · stopped" : ""}`;
}

/** Mittens' prompts on the Scheduled payments screen. */
export const schedulesPrompts = ["When is my next payment?", "How do I pause a scheduled payment?", "Can I change the payment frequency?", "What happens if my balance is low?", "How do I add funds to my agent account?", "Can I set an end date for payments?"];
