// @pipeline reminders
/**
 * Personal reminders from desktop chat. The agent does not improvise a timer: an explicit reminder
 * request is parsed locally, persisted by the native reminder helper, and delivered by that helper's
 * per-user background service. Price alerts are routed earlier in app.ts and remain separate.
 */
import type { Platform, ReminderCreateResult } from "../../platform/types";
import { parseReminder } from "../../reminders/parse";

/** Audit rule for a reminder handled directly by the desktop agent, without an LLM turn. */
export const REMINDER_RULE = "reminder.from_chat";

const REMINDER_CUE = /\b(?:remind(?:\s+me)?|reminder)\b|\b(?:notify|ping)\s+(?:me|us)\b|\bset\s+(?:a\s+)?reminder\b/iu;

/** Null means this is not an explicit personal-reminder request and should follow the usual agent route. */
export function readReminder(text: string, timezone: string, nowMs = Date.now()): { title: string; startLocal: string; timezone: string; rrule: string | null; describe: string } | { question: string } | null {
  if (!REMINDER_CUE.test(text)) return null;
  const parsed = parseReminder(text, { timezone, nowMs });
  return parsed.ok ? parsed.reminder : { question: parsed.question };
}

function when(result: ReminderCreateResult): string {
  if (result.reminder.nextDueMs === null) return result.reminder.startLocal.replace("T", " ");
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: result.reminder.timezone, dateStyle: "medium", timeStyle: "short" }).format(new Date(result.reminder.nextDueMs));
  } catch {
    return result.reminder.startLocal.replace("T", " ");
  }
}

export const reminderLines = {
  saved: (result: ReminderCreateResult) =>
    result.backgroundDelivery
      ? `Reminder set for ${when(result)}: ${result.reminder.title}. I'll notify you even if PAWS is closed.`
      : `Reminder saved for ${when(result)}: ${result.reminder.title}. I couldn't enable background delivery, so it will not notify you while PAWS is closed.`,
  failed: "I couldn't save that reminder, so nothing was scheduled. Please try again.",
  unavailable: "Personal reminders aren't available in this build.",
} as const;

/** Persists the parsed reminder. The native helper validates the fields again at its process boundary. */
export async function saveReminder(
  reminder: Exclude<ReturnType<typeof readReminder>, null | { question: string }>,
  reminders: NonNullable<Platform["reminders"]>,
): Promise<string> {
  try {
    return reminderLines.saved(await reminders.create(reminder));
  } catch {
    return reminderLines.failed;
  }
}
