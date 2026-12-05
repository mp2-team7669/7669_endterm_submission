// @pipeline reminders
/**
 * Personal reminders: turns "Remind me every Monday at 9 AM to attend the meeting" into a validated
 * reminder (title, wall-clock start in an IANA zone, optional RFC 5545 rule), locally and
 * deterministically. No model, no network. When a detail is missing or ambiguous it returns one
 * question instead of guessing (PAWS's rule: ask, don't assume).
 *
 * This runs only on the `pnpm harness remind` path. It never touches the wallet pipeline's masking or
 * slot filling, so transaction amount handling is unchanged. A reminder is text only: "remind me to pay
 * Alice" stores the words "pay Alice", nothing more.
 *
 * Supported: in/after N minutes/hours/days/weeks; today/tonight/tomorrow/day after tomorrow; weekdays
 * (on/next Monday); dates (December 5, 5 December 2026, 2026-12-05); times (8 AM, 6:30 pm, 14:00, noon,
 * midnight); every day/weekday/weekend/Monday[, Wednesday]; every N minutes/hours/days/weeks; hourly;
 * every month on the 1st; every year on December 5; a recurring rule's length ("for 5 days", "10 times").
 */
import { z } from "zod";

export const ParsedReminder = z.strictObject({
  title: z.string().min(1).max(500),
  /** Wall clock in `timezone`, YYYY-MM-DDTHH:MM:SS. */
  startLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/),
  timezone: z.string().min(1).max(64),
  rrule: z.string().max(200).nullable(),
  describe: z.string(),
});
export type ParsedReminder = z.infer<typeof ParsedReminder>;

export type ParseResult = { ok: true; reminder: ParsedReminder } | { ok: false; question: string };

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const RRULE_DAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"] as const;
const ORDINAL_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"] as const;
const DAY_RE = "(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?)\\b";
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b";

interface Civil { y: number; m: number; d: number }
interface Clock { h: number; min: number }
interface Ctx { timezone: string; nowMs: number }

const pad = (n: number) => String(n).padStart(2, "0");
const dayIndex = (s: string) => WEEKDAYS.findIndex((w) => w.startsWith(s.toLowerCase().slice(0, 3)));
const monthIndex = (s: string) => MONTHS.findIndex((m) => m.startsWith(s.toLowerCase().slice(0, 3)));

/** The wall clock of an instant in `timezone`. */
export function localParts(ms: number, timezone: string): Civil & Clock & { s: number; weekday: number } {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "long" });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, min: Number(p.minute), s: Number(p.second), weekday: dayIndex(String(p.weekday).toLowerCase()) };
}

function addDays(c: Civil, n: number): Civil {
  const t = new Date(Date.UTC(c.y, c.m - 1, c.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
const weekdayOf = (c: Civil) => new Date(Date.UTC(c.y, c.m - 1, c.d)).getUTCDay();
const validDate = (c: Civil) => {
  const t = new Date(Date.UTC(c.y, c.m - 1, c.d));
  return t.getUTCFullYear() === c.y && t.getUTCMonth() === c.m - 1 && t.getUTCDate() === c.d;
};
const cmp = (a: Civil, ac: Clock, b: Civil, bc: Clock) => a.y - b.y || a.m - b.m || a.d - b.d || ac.h - bc.h || ac.min - bc.min;
const fmt = (c: Civil, k: Clock, s = 0) => `${c.y}-${pad(c.m)}-${pad(c.d)}T${pad(k.h)}:${pad(k.min)}:${pad(s)}`;

/** Removes the first match of `re` from the working text and returns its groups. */
function take(work: { text: string }, re: RegExp): RegExpExecArray | null {
  const m = re.exec(work.text);
  if (m) work.text = (work.text.slice(0, m.index) + " " + work.text.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim();
  return m;
}

type TimeResult = { clock: Clock } | { question: string } | null;

function takeTime(work: { text: string }, tonight: boolean): TimeResult {
  if (take(work, /\b(?:at\s+)?noon\b/i)) return { clock: { h: 12, min: 0 } };
  if (take(work, /\b(?:at\s+)?midnight\b/i)) return { clock: { h: 0, min: 0 } };
  const ampm = take(work, /\b(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?\s*m\b\.?/i);
  if (ampm) {
    const h = Number(ampm[1]);
    const min = Number(ampm[2] ?? 0);
    if (h < 1 || h > 12 || min > 59) return { question: `"${ampm[0].trim()}" is not a valid time.` };
    const pm = ampm[3]!.toLowerCase() === "p";
    return { clock: { h: (h % 12) + (pm ? 12 : 0), min } };
  }
  const hhmm = take(work, /\b(?:at\s+)?(\d{1,2}):(\d{2})\b/i);
  if (hhmm) {
    const h = Number(hhmm[1]);
    const min = Number(hhmm[2]);
    if (h > 23 || min > 59) return { question: `"${hhmm[0].trim()}" is not a valid time.` };
    // 24-hour if unambiguous (13-23, 0, or a leading zero like 09:30); otherwise ask.
    if (h >= 13 || h === 0 || hhmm[1]!.length === 2 && hhmm[1]!.startsWith("0")) return { clock: { h, min } };
    if (tonight) return { clock: { h: h === 12 ? 12 : h + 12, min } };
    return { question: `Did you mean ${h}:${pad(min)} AM or ${h}:${pad(min)} PM?` };
  }
  const bare = take(work, /\bat\s+(\d{1,2})\b(?!\s*(?:minutes?|mins?|hours?|days?))/i);
  if (bare) {
    const h = Number(bare[1]);
    if (h > 23) return { question: `"${bare[0].trim()}" is not a valid time.` };
    if (h >= 13 || h === 0) return { clock: { h, min: 0 } };
    if (tonight) return { clock: { h: h === 12 ? 12 : h + 12, min: 0 } };
    return { question: `Did you mean ${h} AM or ${h} PM?` };
  }
  return null;
}

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const unitKey = (u: string) => (/^(minutes?|mins?|m)$/i.test(u) ? "m" : /^(hours?|hrs?|h)$/i.test(u) ? "h" : /^(days?|d)$/i.test(u) ? "d" : "w");

export function parseReminder(raw: string, ctx: Ctx): ParseResult {
  const text = raw.normalize("NFKC").replace(/[​-‍﻿]/g, "").replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, question: "What should I remind you about, and when?" };
  if (text.length > 1000) return { ok: false, question: "That reminder is too long; keep it under 1000 characters." };
  const work = { text };
  take(work, /^(?:please\s+)?(?:can you\s+)?(?:set (?:a|up a) reminder(?: for me)?(?: to)?|remind(?:\s+me)?|reminder)\s*[:,-]?\s*/i);
  const now = localParts(ctx.nowMs, ctx.timezone);
  const today: Civil = { y: now.y, m: now.m, d: now.d };
  const nowClock: Clock = { h: now.h, min: now.min };

  // ---- recurrence
  let rrule: string | null = null;
  let describeRule = "";
  let intervalMs: number | null = null;
  let weekdays: number[] | null = null;
  let monthDay: number | null = null;
  let yearly: { m: number; d: number } | null = null;
  let mInterval: RegExpExecArray | null;
  if ((mInterval = take(work, /\bevery\s+(\d+)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?)\b/i))) {
    const n = Number(mInterval[1]);
    const k = unitKey(mInterval[2]!);
    if (n < 1 || n > 10_000) return { ok: false, question: "The interval must be between 1 and 10000." };
    rrule = `FREQ=${({ m: "MINUTELY", h: "HOURLY", d: "DAILY", w: "WEEKLY" } as const)[k as "m"]};INTERVAL=${n}`;
    intervalMs = n * UNIT_MS[k]!;
    describeRule = `Every ${n} ${({ m: "minutes", h: "hours", d: "days", w: "weeks" } as const)[k as "m"]}`;
  } else if (take(work, /\b(?:every\s+(?:single\s+)?hour|hourly)\b/i)) {
    rrule = "FREQ=HOURLY";
    intervalMs = UNIT_MS.h!;
    describeRule = "Every hour";
  } else if (take(work, /\b(?:every\s+minute)\b/i)) {
    rrule = "FREQ=MINUTELY";
    intervalMs = UNIT_MS.m!;
    describeRule = "Every minute";
  } else if (take(work, /\b(?:every\s+weekday|on\s+weekdays|weekdays)\b/i)) {
    weekdays = [1, 2, 3, 4, 5];
    describeRule = "Every weekday";
  } else if (take(work, /\b(?:every\s+weekend|on\s+weekends|weekends)\b/i)) {
    weekdays = [6, 0];
    describeRule = "Every weekend day";
  } else if (take(work, /\b(?:every\s+day|everyday|daily|each\s+day)\b/i)) {
    rrule = "FREQ=DAILY";
    describeRule = "Every day";
  } else {
    const days = take(work, new RegExp(`\\bevery\\s+${DAY_RE}((?:\\s*(?:,|and|&)\\s*${DAY_RE})*)`, "i"));
    const monthly = !days && take(work, /\b(?:every\s+month|monthly)\s+on\s+the\s+(\d{1,2}|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(?:st|nd|rd|th)?\b|\bon\s+the\s+(\d{1,2})(?:st|nd|rd|th)?\s+of\s+every\s+month\b/i);
    const year = !days && !monthly && take(work, new RegExp(`\\b(?:every\\s+year|yearly|annually)\\s+on\\s+(?:${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE})\\b`, "i"));
    if (days) {
      weekdays = [...new Set((days[0].match(new RegExp(DAY_RE, "gi")) ?? []).map(dayIndex))];
      describeRule = `Every ${weekdays.map((d) => WEEKDAYS[d]![0]!.toUpperCase() + WEEKDAYS[d]!.slice(1)).join(", ")}`;
    } else if (monthly) {
      const word = (monthly[1] ?? monthly[2] ?? "").toLowerCase();
      monthDay = /^\d+$/.test(word) ? Number(word) : ORDINAL_WORDS.indexOf(word as (typeof ORDINAL_WORDS)[number]) + 1;
      if (monthDay < 1 || monthDay > 31) return { ok: false, question: "Which day of the month (1-31)?" };
      rrule = `FREQ=MONTHLY;BYMONTHDAY=${monthDay}`;
      describeRule = `Every month on day ${monthDay}`;
    } else if (year) {
      const m = monthIndex((year[1] ?? year[4])!) + 1;
      const d = Number(year[2] ?? year[3]);
      if (!validDate({ y: 2024, m, d })) return { ok: false, question: "That date doesn't exist." };
      yearly = { m, d };
      rrule = "FREQ=YEARLY";
      describeRule = `Every year on ${MONTHS[m - 1]![0]!.toUpperCase()}${MONTHS[m - 1]!.slice(1)} ${d}`;
    } else if (/\bevery\b/i.test(work.text)) {
      return { ok: false, question: "How often? For example: every day at 8 AM, every Monday at 9 AM, every 30 minutes, every month on the 1st." };
    }
  }
  if (weekdays) rrule = `FREQ=WEEKLY;BYDAY=${weekdays.map((d) => RRULE_DAY[d]).join(",")}`;

  // ---- how many times: only on a recurring rule (a one-off keeps "pack for 3 days" as its text), and only
  // in the rule's own period, so "every weekday for 2 weeks" asks instead of guessing 2 or 10.
  const count = rrule && take(work, /\b(?:for\s+(\d{1,4})\s+(times|days?|weeks?|months?|years?)|(\d{1,4})\s+times)\b/i);
  if (rrule && count) {
    const n = Number(count[1] ?? count[3]);
    const unit = (count[2] ?? "times").toLowerCase().replace(/s$/, "");
    const period = rrule === "FREQ=DAILY" ? "day" : weekdays?.length === 1 ? "week" : monthDay !== null ? "month" : yearly ? "year" : null;
    if (unit !== "time" && unit !== period) return { ok: false, question: `How many reminders in total? For example: "${describeRule.toLowerCase()} at 9 AM, 10 times".` };
    if (n < 1 || n > 1000) return { ok: false, question: "How many times (1-1000)?" };
    rrule += `;COUNT=${n}`;
    describeRule += ` (${n} times)`;
  }

  // ---- relative one-off
  const rel = !rrule && take(work, /\b(?:in|after)\s+(an?|half\s+an?|\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|m|h|d)\b/i);
  if (rel) {
    const amount = /^half/i.test(rel[1]!) ? 0.5 : /^an?$/i.test(rel[1]!) ? 1 : Number(rel[1]);
    const ms = amount * UNIT_MS[unitKey(rel[2]!)]!;
    if (!(ms >= 60_000) || ms > 366 * 86_400_000) return { ok: false, question: "Pick a time between 1 minute and 1 year from now." };
    const at = localParts(ctx.nowMs + ms, ctx.timezone);
    const title = cleanTitle(work.text);
    if (!title) return { ok: false, question: "What should I remind you about?" };
    const startLocal = fmt(at, at, at.s);
    return done({ title, startLocal, timezone: ctx.timezone, rrule: null, describe: `Once, ${startLocal.replace("T", " ").slice(0, 16)} (${ctx.timezone})` });
  }

  // ---- day / date
  const tonight = /\btonight\b/i.test(work.text);
  let date: Civil | null = null;
  let explicitDate = false;
  let mm: RegExpExecArray | null;
  if (take(work, /\bday after tomorrow\b/i)) date = addDays(today, 2);
  else if (take(work, /\btomorrow\b/i)) date = addDays(today, 1);
  else if (take(work, /\b(?:today|tonight|this evening)\b/i)) date = today;
  else if ((mm = take(work, /\b(?:on\s+)?(\d{4})-(\d{2})-(\d{2})\b/))) {
    date = { y: Number(mm[1]), m: Number(mm[2]), d: Number(mm[3]) };
    explicitDate = true;
  } else if ((mm = take(work, new RegExp(`\\b(?:on\\s+)?(?:${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE})(?:,?\\s+(\\d{4}))?\\b`, "i")))) {
    const m = monthIndex((mm[1] ?? mm[4])!) + 1;
    const d = Number(mm[2] ?? mm[3]);
    const y = mm[5] ? Number(mm[5]) : today.y;
    date = { y, m, d };
    explicitDate = !!mm[5];
    if (!validDate(date)) return { ok: false, question: "That date doesn't exist." };
    if (!mm[5] && cmp(date, { h: 23, min: 59 }, today, nowClock) < 0) date = { ...date, y: y + 1 };
  } else if ((mm = take(work, new RegExp(`\\b(?:on\\s+|next\\s+|this\\s+)?${DAY_RE}\\b`, "i")))) {
    const want = dayIndex(mm[1]!.toLowerCase());
    const next = /^next/i.test(mm[0]);
    let delta = (want - now.weekday + 7) % 7;
    if (next && delta === 0) delta = 7;
    date = addDays(today, delta);
  }
  if (date && !validDate(date)) return { ok: false, question: "That date doesn't exist." };

  const t = takeTime(work, tonight);
  if (t && "question" in t) return { ok: false, question: t.question };
  const clock = t?.clock ?? null;

  const title = cleanTitle(work.text);
  if (!title) return { ok: false, question: "What should I remind you about?" };

  // ---- assemble
  if (intervalMs !== null) {
    // Interval rules start one interval from now unless a start time was given.
    if (clock || date) {
      const startDay = date ?? today;
      const start = clock ?? nowClock;
      const first = cmp(startDay, start, today, nowClock) > 0 ? fmt(startDay, start) : fmt(startDay === today && !date ? addDays(today, 1) : addDays(startDay, 1), start);
      return done({ title, startLocal: first, timezone: ctx.timezone, rrule, describe: `${describeRule} from ${first.replace("T", " ").slice(0, 16)} (${ctx.timezone})` });
    }
    const at = localParts(ctx.nowMs + intervalMs, ctx.timezone);
    const startLocal = fmt(at, at, 0);
    return done({ title, startLocal, timezone: ctx.timezone, rrule, describe: `${describeRule}, first at ${startLocal.replace("T", " ").slice(0, 16)} (${ctx.timezone})` });
  }
  if (rrule) {
    if (!clock) return { ok: false, question: `At what time? For example: "${describeRule.toLowerCase()} at 9 AM".` };
    let first = date ?? today;
    const matches = (c: Civil) =>
      (weekdays ? weekdays.includes(weekdayOf(c)) : true) && (monthDay === null || c.d === monthDay) && (yearly === null || (c.m === yearly.m && c.d === yearly.d));
    for (let i = 0; i < 800 && (!matches(first) || cmp(first, clock, today, nowClock) <= 0); i++) first = addDays(first, 1);
    if (!matches(first)) return { ok: false, question: "I couldn't find a first date for that schedule." };
    const startLocal = fmt(first, clock);
    return done({ title, startLocal, timezone: ctx.timezone, rrule, describe: `${describeRule} at ${pad(clock.h)}:${pad(clock.min)} (${ctx.timezone}), first ${startLocal.slice(0, 10)}` });
  }
  if (!date && !clock) return { ok: false, question: 'When? For example: "in 10 minutes", "tomorrow at 8 AM", "on December 5 at 6 PM".' };
  if (date && !clock) return { ok: false, question: `At what time on ${date.y}-${pad(date.m)}-${pad(date.d)}?` };
  const day = date ?? today;
  if (!date && cmp(day, clock!, today, nowClock) <= 0) {
    return { ok: false, question: `${pad(clock!.h)}:${pad(clock!.min)} has already passed today. Did you mean tomorrow at that time?` };
  }
  if (cmp(day, clock!, today, nowClock) <= 0) {
    return { ok: false, question: explicitDate || date !== today ? "That time is in the past." : "That time has already passed today. Did you mean tomorrow?" };
  }
  const startLocal = fmt(day, clock!);
  return done({ title, startLocal, timezone: ctx.timezone, rrule: null, describe: `Once, ${startLocal.replace("T", " ").slice(0, 16)} (${ctx.timezone})` });
}

function done(r: ParsedReminder): ParseResult {
  const parsed = ParsedReminder.safeParse(r);
  return parsed.success ? { ok: true, reminder: parsed.data } : { ok: false, question: "I couldn't turn that into a reminder; try rephrasing it." };
}

/** What's left after the time words, as the reminder text. */
export function cleanTitle(rest: string): string {
  let t = rest.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i++) {
    t = t
      .replace(/^(?:to|that|about|for|of|remind\s+me|i\s+(?:need|have|want)\s+to|i\s+should|me\s+to)\s+/i, "")
      .replace(/\s+(?:at|on|in|from|starting)$/i, "")
      .replace(/^(?:at|on|in)\s+/i, "")
      .replace(/^[,.;:\-\s]+|[,;:\-\s]+$/g, "")
      .trim();
  }
  return t.replace(/[.!]+$/, "").trim();
}
