/**
 * The new-payment form's values → the exact `create_schedule` input (src-tauri commands/schedules.rs).
 *
 * Pure functions, no IPC. The limits follow `pnpm harness schedule create` (backend/cli/harness/
 * schedule.ts, buildInput) so a schedule made here and one made in the terminal get the same
 * authorization, and are never looser than what the user asked for:
 *   - each payment at most the amount; a one-time schedule is one payment; with a number of
 *     payments the total is amount × payments
 *   - grace window 10 minutes (a payment later than that is "missed", not sent)
 *   - the authorization (the limited signing key) ends an hour after the last payment's grace
 *     window, or 30 days after the first payment when no number of payments is given
 * Rust validates every field again; this only catches mistakes before the PIN is asked for.
 */

import { describeRecurrence, parseCustomMinutes, parseRecurrenceText, type Recurrence } from "@paws/core/schedule/recurrence";

export type { Recurrence };
export { describeRecurrence, parseCustomMinutes };
export const RECURRENCES: { value: "once" | "daily" | "weekly" | "monthly"; label: string }[] = [
  { value: "once", label: "Once" },
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
];

export const SEPOLIA = "eip155:11155111";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Default grace window for daily / weekly / monthly / once schedules. */
export const GRACE_MS = 10 * MINUTE;
/** Without a number of payments, the authorization lasts this long after the first payment. */
const DEFAULT_VALID_MS = 30 * DAY;
/** The longest authorization Rust accepts. */
const MAX_VALIDITY_MS = 366 * DAY;

export function maxPeriodMs(r: Recurrence): number {
  switch (r) {
    case "once":
      return 0;
    case "daily":
      return DAY;
    case "weekly":
      return 7 * DAY;
    case "monthly":
      return 31 * DAY;
  }
  const mins = parseCustomMinutes(r);
  return mins !== null ? mins * MINUTE : 0;
}

export function graceForRecurrence(r: Recurrence | ""): number {
  if (!r) return GRACE_MS;
  const mins = parseCustomMinutes(r);
  if (mins === null) return GRACE_MS;
  return Math.max(10_000, Math.min(GRACE_MS, Math.floor((mins * MINUTE) / 2)));
}

export function customRecurrenceFrom(hoursText: string, minutesText: string): Recurrence | "" {
  const h = hoursText.trim() === "" ? 0 : Number(hoursText.trim());
  const m = minutesText.trim() === "" ? 0 : Number(minutesText.trim());
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || m < 0) return "";
  const total = h * 60 + m;
  if (total < 1 || total > 525_600) return "";
  return `every:${total}m`;
}

export function splitCustomMinutes(r: string): { customHours: string; customMinutes: string } {
  const mins = parseCustomMinutes(r);
  if (mins === null) return { customHours: "", customMinutes: "" };
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return { customHours: h > 0 ? String(h) : "0", customMinutes: String(m) };
}

/** What `create_schedule` takes (CreateScheduleInput in backend/src/platform/bindings.ts). */
export interface CreateScheduleInput {
  wallet: string;
  account: string;
  chainId: string;
  recipient: string;
  amountWei: string;
  recurrence: Recurrence;
  startLocal: string;
  timezone: string;
  graceMs: number;
  maxAmountWei: string;
  maxTotalWei: string | null;
  maxPayments: number | null;
  feeCapWei: string;
  validUntil: number;
  label: string | null;
}

/** The form as typed. */
export interface ScheduleForm {
  recipient: string;
  amount: string;
  /** "" until chosen (a schedule from chat that didn't say how often), or "custom" when hours/minutes are being typed. */
  recurrence: Recurrence | "custom" | "";
  /** Custom interval hours (when recurrence is "custom" or `every:<N>m`). */
  customHours: string;
  /** Custom interval minutes (when recurrence is "custom" or `every:<N>m`). */
  customMinutes: string;
  /** `<input type="datetime-local">` value: "YYYY-MM-DDTHH:MM", local time. */
  start: string;
  /** Number of payments, optional for repeating schedules ("" = until the authorization ends). */
  times: string;
  label: string;
}

/** "0.001" → 1000000000000000n. Null unless a positive ETH amount with at most 18 decimals. */
export function parseEthWei(text: string): bigint | null {
  const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(text.trim());
  if (!m) return null;
  const wei = BigInt(m[1] ?? "0") * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0") || "0");
  return wei > 0n ? wei : null;
}

/**
 * Gas one scheduled payment can use: it redeems an on-chain grant, measured at up to 349,397 gas on
 * Sepolia's DelegationManager (research/scopes/21-lane-b-plan.md), not a 21,000-gas transfer.
 * The same numbers as `pnpm harness schedule create` (backend/cli/harness/schedule.ts). The wallet
 * core refuses a fee cap above 0.02 ETH whatever is computed here (commands/schedules.rs MAX_FEE_CAP_WEI).
 */
export const REDEMPTION_GAS = 350_000n;
/** Room for fees to rise before a payment is due. */
export const FEE_HEADROOM = 3n;

/**
 * One scheduled payment's fees today, from a plain send's preview (its gas limit, its worst-case and
 * estimated fee, in wei): the estimate, and the default fee cap (max fee per gas × REDEMPTION_GAS ×
 * FEE_HEADROOM). Null for a preview without gas.
 */
export function scheduledFees(gas: bigint, maxFee: bigint, estimatedFee: bigint): { estimatedFeeWei: bigint; feeCapWei: bigint } | null {
  if (gas <= 0n || maxFee <= 0n) return null;
  return { estimatedFeeWei: (estimatedFee * REDEMPTION_GAS) / gas, feeCapWei: (maxFee / gas) * REDEMPTION_GAS * FEE_HEADROOM };
}

/** "YYYY-MM-DDTHH:MM" for `when` in this computer's time zone (the form's default and minimum). */
export function localInputValue(when: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${when.getFullYear()}-${p(when.getMonth() + 1)}-${p(when.getDate())}T${p(when.getHours())}:${p(when.getMinutes())}`;
}

export function resolvedRecurrence(f: Pick<ScheduleForm, "recurrence" | "customHours" | "customMinutes">): Recurrence | "" {
  if (f.recurrence === "custom") return customRecurrenceFrom(f.customHours, f.customMinutes);
  return f.recurrence;
}

/** The first problem with the form, or null when it can be reviewed. */
export function formError(f: ScheduleForm, now: number): string | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(f.recipient.trim())) return "Enter the recipient's 0x address (40 hex characters).";
  if (/^0x0{40}$/i.test(f.recipient.trim())) return "That's the zero address: ETH sent there is lost.";
  if (parseEthWei(f.amount) === null) return "Enter an ETH amount like 0.001 (more than 0, at most 18 decimals).";
  if (f.recurrence === "custom" && customRecurrenceFrom(f.customHours, f.customMinutes) === "") {
    return "Enter a custom interval of at least 1 minute (hours and/or minutes).";
  }
  const rec = resolvedRecurrence(f);
  if (rec === "") return "Choose how often it repeats.";
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(f.start)) return "Pick the date and time of the first payment.";
  if (new Date(f.start).getTime() <= now) return "The first payment must be in the future.";
  if (rec !== "once" && f.times.trim() !== "" && !/^[1-9]\d{0,3}$/.test(f.times.trim())) return "Number of payments is a whole number from 1.";
  if (f.label.trim().length > 64) return "The name can be at most 64 characters.";
  return null;
}

/**
 * The exact input for `create_schedule`. `feeCapWei` is the highest fee one payment may pay.
 * Throws with a readable message when the authorization would last more than 366 days.
 */
export function buildScheduleInput(f: ScheduleForm, wallet: string, account: string, feeCapWei: bigint, now: number): CreateScheduleInput {
  const amountWei = parseEthWei(f.amount);
  if (amountWei === null) throw new Error("Enter a valid ETH amount.");
  const recurrence = resolvedRecurrence(f);
  if (recurrence === "") throw new Error("Choose how often it repeats.");
  const first = new Date(f.start).getTime();
  const payments = recurrence === "once" ? 1 : f.times.trim() === "" ? null : Number(f.times.trim());
  const graceMs = graceForRecurrence(recurrence);
  const validUntil = payments !== null ? first + (payments - 1) * maxPeriodMs(recurrence) + graceMs + HOUR : first + DEFAULT_VALID_MS;
  if (validUntil - now > MAX_VALIDITY_MS) throw new Error("A schedule can be authorized for at most 366 days: use fewer payments or an earlier start.");
  const label = f.label.trim();
  return {
    wallet,
    account,
    chainId: SEPOLIA,
    recipient: f.recipient.trim(),
    amountWei: amountWei.toString(),
    recurrence,
    startLocal: f.start,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    graceMs,
    maxAmountWei: amountWei.toString(),
    maxTotalWei: payments === null ? null : (amountWei * BigInt(payments)).toString(),
    maxPayments: payments,
    feeCapWei: feeCapWei.toString(),
    validUntil,
    label: label === "" ? null : label,
  };
}

/** What the agent understood for a schedule (`prefill` of its schedule_form reply), as plain values. */
export interface SchedulePrefill {
  recipient: string | null;
  amount: string | null;
  token: string | null;
  /** Free text from the user's words, e.g. "daily 12:42 PM", "every month". */
  recurrence: string | null;
  /** "YYYY-MM-DD HH:MM", a date, or a time, as the agent found it. */
  startLocal: string | null;
  /** Number of payments if the user asked for a count (e.g. "for 10 times"). */
  maxPayments?: number | null;
  /** Optional schedule name/label extracted from the user's message. */
  label?: string | null;
}

/** "12:42 PM", "9 am", "21:30" -> [hours, minutes], or null. */
function timeIn(text: string): [number, number] | null {
  const m = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text.replace(/\d{4}-\d{2}-\d{2}[T\s]?/, " "));
  if (!m || (!m[2] && !m[3])) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? "0");
  const ap = m[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  return h < 24 && min < 60 ? [h, min] : null;
}

/**
 * The schedule form from what the agent understood. Only what the user said is filled in; the rest
 * stays empty for them to fill (number of payments and name are optional anyway):
 *   - repeat: from words like daily / every week, else left unchosen;
 *   - first payment: a date and time as given; a time alone means its next occurrence (today if
 *     still ahead, else tomorrow); a date alone, or nothing, is left empty.
 * `notice` explains a value the form can't take (only Sepolia ETH can be scheduled).
 */
export function formFromPrefill(p: SchedulePrefill, now: Date): { form: ScheduleForm; notice: string | null } {
  const words = `${p.recurrence ?? ""} ${p.startLocal ?? ""}`;
  const parsedRec = parseRecurrenceText(p.recurrence ?? "") ?? parseRecurrenceText(words) ?? "";
  const isCustom = parsedRec !== "" && parseCustomMinutes(parsedRec) !== null;
  const { customHours, customMinutes } = isCustom ? splitCustomMinutes(parsedRec) : { customHours: "", customMinutes: "" };
  const date = /(\d{4}-\d{2}-\d{2})/.exec(p.startLocal ?? "")?.[1] ?? null;
  const time = timeIn(p.startLocal ?? "") ?? timeIn(p.recurrence ?? "");
  let start = "";
  if (date && time) start = `${date}T${String(time[0]).padStart(2, "0")}:${String(time[1]).padStart(2, "0")}`;
  else if (time) {
    const next = new Date(now);
    next.setHours(time[0], time[1], 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    start = localInputValue(next);
  }
  const token = p.token?.trim().toUpperCase() ?? null;
  return {
    form: {
      recipient: p.recipient ?? "",
      amount: p.amount ?? "",
      recurrence: isCustom ? "custom" : parsedRec,
      customHours,
      customMinutes,
      start,
      times: p.maxPayments && Number.isInteger(p.maxPayments) && p.maxPayments > 0 ? String(p.maxPayments) : "",
      label: p.label?.trim() ?? "",
    },
    notice: token && token !== "ETH" ? `Only Sepolia ETH can be scheduled for now, not ${token}. Enter the amount in ETH.` : null,
  };
}
