// @pipeline alignment
/**
 * Trace format v2 (docs/tasks/judge-trace-v2.md): a proposed action as the alignment judge reads it, one fixed line
 * per field, each value in the user's terms next to the exact value, so the judge compares by surface match and code
 * keeps every lookup and every sum. Built by code from the resolved request (the review card's data), never by a model.
 *
 * training/src/training/action_view.py render_action() is a byte-for-byte port; the parity fixture
 * (tests/parity/fixtures/judge_action_lines.json) holds them together. Browser-safe: no Node APIs.
 */
import { z } from "zod";

const Decimal = z.string().regex(/^\d+(\.\d+)?$/, "a plain decimal");
const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "a 20-byte hex address");

/** Where a recipient comes from. The name next to it is only ever a saved contact's or an account's, as stored. */
export const RecipientSource = z.string().regex(/^(saved contact|your account|address you typed|ENS \S+|invoice \S+)$/);

export const ScheduleView = z.strictObject({
  /** once | daily | weekly | monthly | every:<N>m (schedule/recurrence.ts). */
  recurrence: z.string().regex(/^(once|daily|weekly|monthly|every:[1-9]\d*m)$/),
  /** Local wall-clock start, "YYYY-MM-DDTHH:MM". */
  startLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  timezone: z.string().min(1),
  maxPayments: z.number().int().positive().optional(),
});
export type ScheduleView = z.infer<typeof ScheduleView>;

export const ActionView = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("send"),
    to: z.strictObject({ name: z.string().min(1).optional(), source: RecipientSource, address: Address }),
    /** `usd`: only when the user gave the amount in dollars, as their own figure (at most two decimals). */
    amount: z.strictObject({ value: Decimal, token: z.string().min(1), usd: z.string().regex(/^\d+(\.\d{1,2})?$/).optional() }),
    chainId: z.number().int().positive(),
    schedule: ScheduleView.optional(),
    data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/).optional(),
  }),
  z.strictObject({
    action: z.literal("swap"),
    pay: z.strictObject({ value: Decimal, token: z.string().min(1) }),
    /** `about`: the quote's expected output, when there is one. */
    receive: z.strictObject({ token: z.string().min(1), about: Decimal.optional() }),
    slippageBps: z.number().int().min(0),
    chainId: z.number().int().positive(),
  }),
]);
export type ActionView = z.infer<typeof ActionView>;

const NETWORKS: Record<number, string> = { 11155111: "Sepolia", 1: "Ethereum mainnet" };
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "0.0100" -> "0.01", "007" -> "7": no trailing zeros, no exponent. */
export function canonicalDecimal(s: string): string {
  const [int = "0", frac = ""] = s.split(".");
  const i = int.replace(/^0+(?=\d)/, "");
  const f = frac.replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
}

function usd(s: string): string {
  const [int = "0", frac = ""] = s.split(".");
  return `$${int.replace(/^0+(?=\d)/, "")}.${frac.padEnd(2, "0")}`;
}

function weekday(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
}

function scheduleLine(s: ScheduleView): string {
  const [date = "", time = ""] = s.startLocal.split("T");
  const day = weekday(date);
  const every = /^every:(\d+)m$/.exec(s.recurrence);
  const when =
    s.recurrence === "once"
      ? `once, ${day} ${date} ${time}`
      : s.recurrence === "weekly"
        ? `weekly, every ${day} ${time}, first ${date}`
        : s.recurrence === "daily"
          ? `daily, every day ${time}, first ${day} ${date}`
          : s.recurrence === "monthly"
            ? `monthly, every month on day ${Number(date.slice(8))} ${time}, first ${day} ${date}`
            : `every ${every?.[1]} minutes, first ${day} ${date} ${time}`;
  return `${when}, ${s.timezone}${s.maxPayments ? `, at most ${s.maxPayments} payment${s.maxPayments === 1 ? "" : "s"}` : ""}`;
}

function contractData(hex: string): string | null {
  const bytes = (hex.length - 2) / 2;
  if (bytes === 0) return null;
  return `${bytes > 4 ? `${hex.slice(0, 10)}…` : hex} (${bytes} byte${bytes === 1 ? "" : "s"})`;
}

/** The action block, without the "PROPOSED ACTION:" header. Lines in a fixed order; a line with nothing to say is left out. */
export function renderAction(input: ActionView): string {
  const v = ActionView.parse(input);
  const line = (label: string, value: string | null | undefined) => (value ? [`${label}: ${value}`] : []);
  const network = NETWORKS[v.chainId] ?? `chain ${v.chainId}`;
  if (v.action === "send") {
    const amount = `${canonicalDecimal(v.amount.value)} ${v.amount.token}${v.amount.usd ? ` (${usd(v.amount.usd)})` : ""}`;
    return [
      ...line("action", "send"),
      ...line("to", `${v.to.name ? `${v.to.name} ` : ""}(${v.to.source}) ${v.to.address}`),
      ...line("amount", amount),
      ...line("network", network),
      ...line("schedule", v.schedule && scheduleLine(v.schedule)),
      ...line("contract data", v.data && contractData(v.data)),
    ].join("\n");
  }
  return [
    ...line("action", "swap"),
    ...line("pay", `${canonicalDecimal(v.pay.value)} ${v.pay.token}`),
    ...line("receive", `${v.receive.token}${v.receive.about ? ` (about ${canonicalDecimal(v.receive.about)})` : ""}`),
    ...line("network", network),
    ...line("limit", `slippage ${canonicalDecimal(`${Math.floor(v.slippageBps / 100)}.${String(v.slippageBps % 100).padStart(2, "0")}`)}%`),
  ].join("\n");
}
