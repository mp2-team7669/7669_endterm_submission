// @pipeline zkapi-payment
/**
 * Where the AI balance stands, in words, for the chip by the model picker and for a chat reply the balance couldn't
 * pay: from Rust's `zkapi.status` (the note) and the sidecar's `llm.status` (node.hold: why the note can't pay the
 * next call, and since when). Words as in ZkapiSection: "AI balance", "the AI service"; never note, node or gwei.
 */
import type { LlmStatus } from "@paws/core/schemas/harness";
import { isAlmostEmpty, type ZkStatus } from "@/features/settings/components/ZkapiSection";

export type BalanceHold = NonNullable<LlmStatus["node"]["hold"]>;

/** The AI service settles a conversation that ended without it within about 17 minutes (serverd's sweep, W = 1,020 s);
 *  past this the wait is no longer normal. */
export const SETTLE_LATE_MS = 20 * 60_000;

export type BalanceState =
  | { kind: "none" }
  | { kind: "adding" }
  | { kind: "ok"; low: boolean }
  | { kind: "settling"; since: number; late: boolean }
  | { kind: "withdrawing"; payableAt: number }
  | { kind: "withheld" }
  | { kind: "unreachable" };

export function balanceState(s: ZkStatus | null, hold: BalanceHold | undefined, now = Date.now()): BalanceState {
  if (s?.escape) return { kind: "withdrawing", payableAt: s.escape.challengeDeadline * 1000 };
  if (s?.withheld) return { kind: "withheld" };
  if (!s?.note) return s?.depositPending ? { kind: "adding" } : { kind: "none" };
  if (hold?.kind === "settling") return { kind: "settling", since: hold.since, late: now - hold.since >= SETTLE_LATE_MS };
  if (hold?.kind === "node") return { kind: "unreachable" };
  return { kind: "ok", low: isAlmostEmpty(s) };
}

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const ELSEWHERE = "Meanwhile, pick another model under the message box: your own NEAR AI key, OpenRouter, or a model on this computer.";

/** One line for the chip's popover, or null when there is nothing to add to the balance itself. */
export function balanceLine(b: BalanceState): string | null {
  switch (b.kind) {
    case "none":
      return "You have no AI balance yet. Add funds to use NEAR AI privately.";
    case "adding":
      return "Your funds are being added. This takes a minute or two.";
    case "ok":
      return b.low ? "Your AI balance is too low to start a new conversation. Withdraw it and add funds again." : null;
    case "settling":
      return b.late
        ? `The AI service still hasn't finished charging your last conversation (waiting since ${time(b.since)}). It may be down: you can withdraw your balance without it.`
        : `The AI service is finishing the charge for your last conversation (since ${time(b.since)}). Replies use your balance again once it's done, usually within a few minutes.`;
    case "withdrawing":
      return Date.now() >= b.payableAt
        ? "Your withdrawal is ready: pay it out, then add funds again."
        : `Your balance is being withdrawn. It can be paid out after ${time(b.payableAt)}.`;
    case "withheld":
      return "PAWS stopped using your AI balance: the AI service's last balance didn't match what PAWS saw. Terminate it in Settings → Private AI payments.";
    case "unreachable":
      return "The AI service isn't answering properly right now.";
  }
}

/** The chat's text when the balance couldn't pay a reply for one of these reasons, or null (another failure). */
export function heldReplyText(b: BalanceState): string | null {
  switch (b.kind) {
    case "settling":
      return b.late
        ? `Your AI balance can't pay for this reply: the AI service still hasn't finished charging your last conversation (waiting since ${time(b.since)}), which normally takes a few minutes. It may be down. Nothing is lost: you can withdraw your balance without it. ${ELSEWHERE}`
        : `Your AI balance can't pay for this reply yet: the AI service is finishing the charge for your last conversation (since ${time(b.since)}). Nothing is lost, and it usually takes a few minutes. ${ELSEWHERE}`;
    case "withdrawing":
      return `Your AI balance is being withdrawn, so it can't pay for replies. ${balanceLine(b) ?? ""} ${ELSEWHERE}`;
    case "withheld":
      return `${balanceLine(b) ?? ""} ${ELSEWHERE}`;
    case "unreachable":
      return `The AI service isn't answering properly right now, so your AI balance can't pay for this reply. Try again in a minute. ${ELSEWHERE}`;
    default:
      return null;
  }
}
