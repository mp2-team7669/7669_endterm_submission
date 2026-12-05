/**
 * Schedule recurrence in IANA time zones, using only Intl (no copied time-zone database).
 *
 * A schedule is a local start ("2026-12-01T09:00"), an IANA zone ("Europe/Berlin") and a
 * recurrence. Occurrence k is computed from the start directly, never from occurrence k-1, so
 * nothing drifts:
 *   once     only k = 0
 *   daily    start date + k days, same local time
 *   weekly   start date + 7k days, same local time
 *   monthly  start month + k on the ORIGINAL day of the month (anchorDay); in a shorter month,
 *            its last day (31 Jan -> 28/29 Feb -> 31 Mar)
 *
 * Local time -> UTC instant (what Rust stores and compares):
 *   - a local time that doesn't exist (spring-forward gap) moves forward by the gap:
 *     02:30 on a night that jumps 02:00 -> 03:00 becomes 03:30
 *   - a local time that happens twice (fall-back) uses the first, earlier instant
 *
 * Grace: an occurrence may start until `at + graceMs`. Later, it is "missed" and needs the
 * owner's review. One that comes due while the schedule is paused is "skipped" and never paid.
 * Grace is required (there is no default) and must be shorter than the shortest real period.
 */

export type CustomRecurrence = `every:${number}m`;
export type Recurrence = "once" | "daily" | "weekly" | "monthly" | CustomRecurrence;
export const RECURRENCES: readonly ("once" | "daily" | "weekly" | "monthly")[] = ["once", "daily", "weekly", "monthly"];
const CUSTOM_RE = /^every:([1-9]\d{0,5})m$/;
export const MAX_CUSTOM_MINUTES = 525_600; // 365 days

/** Returns the positive minute interval for `"every:<N>m"`, or null if invalid / out of range. */
export function parseCustomMinutes(r: string): number | null {
  const m = CUSTOM_RE.exec(r);
  if (!m) return null;
  const mins = Number(m[1]);
  return Number.isSafeInteger(mins) && mins >= 1 && mins <= MAX_CUSTOM_MINUTES ? mins : null;
}

export function isRecurrence(r: string): r is Recurrence {
  return (RECURRENCES as readonly string[]).includes(r) || parseCustomMinutes(r) !== null;
}

/** Human label for any recurrence, e.g. `"every:90m"` -> `"Every 1h 30m"`. */
export function describeRecurrence(r: Recurrence): string {
  switch (r) {
    case "once":
      return "Once";
    case "daily":
      return "Daily";
    case "weekly":
      return "Weekly";
    case "monthly":
      return "Monthly";
  }
  const mins = parseCustomMinutes(r);
  if (mins === null) return r;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `Every ${h}h ${m}m`;
  if (h > 0) return `Every ${h}h`;
  return `Every ${m}m`;
}

/** Parses natural-language recurrence phrases (e.g. `"every 5 minutes"`, `"every 2 hours"`, `"daily"`). */
export function parseRecurrenceText(text: string): Recurrence | null {
  const s = text.trim();
  if (!s) return null;
  if (isRecurrence(s)) return s;
  const low = s.toLowerCase();
  if (/\b(?:once|one[- ]?time|single)\b/.test(low)) return "once";

  // Combined hours + minutes: "every 1 hour 30 minutes", "every 2h 15m"
  const hm = /\bevery\s+(\d{1,3})\s*(?:hours?|hrs?|h)\s*(?:and\s*)?(\d{1,3})\s*(?:minutes?|mins?|m)\b/i.exec(low);
  if (hm) {
    const total = Number(hm[1]) * 60 + Number(hm[2]);
    if (total >= 1 && total <= MAX_CUSTOM_MINUTES) return `every:${total}m`;
  }
  // Every N minutes / every minute
  const minsM = /\bevery\s+(\d{1,6})\s*(?:minutes?|mins?|m)\b/i.exec(low);
  if (minsM) {
    const n = Number(minsM[1]);
    if (n >= 1 && n <= MAX_CUSTOM_MINUTES) return `every:${n}m`;
  }
  if (/\b(?:every\s+minute|per\s+minute|each\s+minute|minutely)\b/i.test(low)) return "every:1m";

  // Every N hours / hourly
  const hrsM = /\bevery\s+(\d{1,4})\s*(?:hours?|hrs?|h)\b/i.exec(low);
  if (hrsM) {
    const total = Number(hrsM[1]) * 60;
    if (total >= 1 && total <= MAX_CUSTOM_MINUTES) return `every:${total}m`;
  }
  if (/\b(?:every\s+hour|hourly|each\s+hour)\b/i.test(low)) return "every:60m";

  if (/\b(?:daily|every\s*day|each\s*day|everyday|roz)\b/.test(low)) return "daily";
  if (/\b(?:weekly|every\s*week|each\s*week)\b/.test(low)) return "weekly";
  if (/\b(?:monthly|every\s*month|each\s*month)\b/.test(low)) return "monthly";
  return null;
}

/** Formats a UTC epoch (ms) as `"YYYY-MM-DDTHH:MM"` in the given IANA timezone (falling back to UTC). */
export function formatLocalInZone(epochMs: number, timezone: string): string {
  const safeZone = (() => {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: timezone });
      return timezone;
    } catch {
      return "UTC";
    }
  })();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const h = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${h}:${get("minute")}`;
}

/**
 * Resolves relative start phrases (e.g. `"starting from today after 5 mins"`, `"in 10 minutes"`,
 * `"after 2 hours"`, `"tomorrow at 9 am"`) to `"YYYY-MM-DDTHH:MM"` in `timezone`.
 */
export function parseRelativeStartLocal(text: string, timezone: string, nowMs = Date.now()): string | null {
  const s = text.trim();
  if (!s) return null;

  // "starting from today after 5 mins", "after 5 mins", "in 10 minutes", "5 mins from now"
  const relMin =
    /(?:(?:starting|start)\s+(?:from\s+)?(?:today\s+)?)?(?:after|in)\s+(\d{1,4})\s*(?:minutes?|mins?|m)\b/i.exec(s) ??
    /\b(\d{1,4})\s*(?:minutes?|mins?|m)\s+from\s+now\b/i.exec(s);
  if (relMin) {
    const mins = Number(relMin[1]);
    if (Number.isSafeInteger(mins) && mins >= 1 && mins <= MAX_CUSTOM_MINUTES) {
      return formatLocalInZone(nowMs + mins * 60_000, timezone);
    }
  }

  const relHr =
    /(?:(?:starting|start)\s+(?:from\s+)?(?:today\s+)?)?(?:after|in)\s+(\d{1,3})\s*(?:hours?|hrs?|h)\b/i.exec(s) ??
    /\b(\d{1,3})\s*(?:hours?|hrs?|h)\s+from\s+now\b/i.exec(s);
  if (relHr) {
    const hrs = Number(relHr[1]);
    if (Number.isSafeInteger(hrs) && hrs >= 1 && hrs <= 8760) {
      return formatLocalInZone(nowMs + hrs * 3600_000, timezone);
    }
  }

  // "tomorrow at 9 am" / "today at 14:30"
  const dayTime = /\b(today|tomorrow)\b(?:\s+at\s+|\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(s);
  if (dayTime && (dayTime[3] || dayTime[4])) {
    let h = Number(dayTime[2]);
    const min = Number(dayTime[3] ?? "0");
    const ap = dayTime[4]?.toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    if (h < 24 && min < 60) {
      const baseMs = dayTime[1]!.toLowerCase() === "tomorrow" ? nowMs + 86_400_000 : nowMs;
      const datePart = formatLocalInZone(baseMs, timezone).slice(0, 10);
      return `${datePart}T${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
    }
  }

  return null;
}

/** Extracts an explicit payment count like `"for 10 times"`, `"10 payments"`, `"5 runs"`, or `"10x"`. */
export function parseMaxPaymentsText(text: string): number | null {
  const m =
    /(?:\bfor\s+)?\b(\d{1,4})\s*(?:times?|payments?|runs?|occurrences?)\b/i.exec(text) ??
    /\b(\d{1,4})x\b/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 && n <= 1000 ? n : null;
}

const STOP_LABEL_RE = /^(?:\d|me$|him$|her$|them$|now$|today$|tomorrow$|ever$|always$|forever$|once$|daily$|weekly$|monthly$|sepolia$|eth$|usdc$|usdt$|dai$|weth$|link$)/i;

/** Extracts an optional schedule name/label such as `called "Rent"`, `named Allowance`, or `for rent`. */
export function extractScheduleLabel(text: string): string | null {
  const clean = (raw: string | undefined): string | null => {
    if (!raw) return null;
    const trimmed = raw.trim().replace(/^["']|["']$/g, "").replace(/[.,!?]+$/, "").trim();
    if (!trimmed || trimmed.length > 80 || STOP_LABEL_RE.test(trimmed)) return null;
    return trimmed;
  };
  const explicit =
    /\b(?:named|called|labeled|label|title)\s*(?::|=)?\s*"([^"\n]{1,80})"/i.exec(text) ??
    /\b(?:named|called|labeled|label|title)\s*(?::|=)?\s*'([^'\n]{1,80})'/i.exec(text) ??
    /\b(?:named|called|labeled|label|title)\s*(?::|=)?\s+([a-zA-Z0-9][a-zA-Z0-9 _-]{0,40}?)(?=\s+(?:every|daily|weekly|monthly|once|at|on|starting|from|to|for|with)\b|\s*[.,!?]|$)/i.exec(text);
  if (explicit) return clean(explicit[1]);

  const forMatch = /\bfor\s+([a-zA-Z][a-zA-Z0-9 _-]{1,35}?)(?=\s+(?:every|daily|weekly|monthly|once|at|on|starting|from|to|with)\b|\s*[.,!?]|$)/i.exec(text);
  return forMatch ? clean(forMatch[1]) : null;
}

export interface ScheduleWhen {
  /** null: the words name no recurrence (a dated request with none is a one-time payment; the caller decides). */
  recurrence: Recurrence | null;
  /** The first run, "YYYY-MM-DDTHH:MM" in the caller's zone; null: the words don't say when, so the user is asked. */
  startLocal: string | null;
  /**
   * Set when the words ask for a repeat no recurrence can express ("the first monday of every month", "every other
   * week"): recurrence and start are then null, never the nearest kind, and the caller asks `question`. `rest` is the
   * text without that phrase, for the user's answer to complete.
   */
  unsupported?: { question: string; rest: string };
}

const ORDINAL_WEEKDAY_RE =
  /\b(?:(?:every|each|on)\s+)?(?:the\s+)?(?:first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last)\s+(sunday|monday|mon|tuesday|tues?|wednesday|wed|thursday|thurs?|thu|friday|fri|saturday)s?(?:\s+(?:of|in)\s+(?:every|each|the|a)\s+month)?\b/i;
const ALTERNATE_WEEK_RE =
  /\b(?:every|each)\s+(?:other|alternate|2|two)\s+weeks?\b|\b(?:every|each)\s+(?:other|alternate)\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b|\balternate\s+(?:weeks|(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)s)\b|\bbi-?weekly\b|\bfortnight(?:ly)?\b|\bonce\s+(?:in|every)\s+(?:2|two)\s+weeks\b/i;
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** A repeat the five recurrences can't express, with the fixed question to ask instead (never the nearest kind). */
function unsupportedRepeat(text: string): ScheduleWhen["unsupported"] {
  const nth = ORDINAL_WEEKDAY_RE.exec(text);
  if (nth) {
    const day = WEEKDAY_NAMES[WEEKDAY_INDEX.find(([re]) => re.test(nth[1]!.toLowerCase()))![1]]!;
    return {
      question: `I can't repeat on a weekday's place in the month, like the first ${day} of every month. I can repeat monthly on a fixed day ("on the 7th of every month") or weekly ("every ${day.toLowerCase()}"). Which one?`,
      rest: cut(text, nth.index, nth[0].length),
    };
  }
  const alt = ALTERNATE_WEEK_RE.exec(text);
  if (alt) {
    return {
      question: `I can't repeat every other week yet. I can repeat weekly ("every monday") or monthly on a fixed day ("on the 7th of every month"). Which one?`,
      rest: cut(text, alt.index, alt[0].length),
    };
  }
  return undefined;
}

const cut = (text: string, at: number, length: number) => `${text.slice(0, at)} ${text.slice(at + length)}`.replace(/\s+/g, " ").trim();

// Full weekday names and unambiguous short forms ("sat" / "sun" are left out: SUN is a token), English and Hindi.
const WEEKDAY_RE =
  /\b(sunday|ravivaa?r|monday|mon|somvaa?r|tuesday|tues?|mangalvaa?r|wednesday|wed|budhvaa?r|thursday|thurs?|thu|guruvaa?r|brihaspativaa?r|friday|fri|shukravaa?r|saturday|shanivaa?r)(s)?\b/i;
const WEEKDAY_INDEX: readonly [RegExp, number][] = [
  [/^(?:sun|ravi)/, 0], [/^(?:mon|som)/, 1], [/^(?:tue|mangal)/, 2], [/^(?:wed|budh)/, 3],
  [/^(?:thu|guru|brihaspati)/, 4], [/^(?:fri|shukra)/, 5], [/^(?:sat|shani)/, 6],
];
const TIME_RE = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):(\d{2})\b|\b(\d{1,2})(?::(\d{2}))?\s*baje\b/i;
const MONTH_DAY_RE = /\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/i;
const DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/;

/** "9am", "9:30 pm", "21:00", "9 baje" (shaam / raat: evening); null when there is none or it isn't a real time. */
function timeOfDay(text: string): { hour: number; minute: number } | null {
  const m = TIME_RE.exec(text);
  if (!m) return null;
  let hour: number;
  let minute: number;
  if (m[1] !== undefined) {
    hour = Number(m[1]);
    minute = Number(m[2] ?? "0");
    if (hour < 1 || hour > 12) return null;
    if (m[3]!.toLowerCase() === "pm" && hour < 12) hour += 12;
    if (m[3]!.toLowerCase() === "am" && hour === 12) hour = 0;
  } else if (m[4] !== undefined) {
    hour = Number(m[4]);
    minute = Number(m[5]);
  } else {
    hour = Number(m[6]);
    minute = Number(m[7] ?? "0");
    if (/\b(?:shaam|sham|raat|dopahar)\b/i.test(text) && hour < 12) hour += 12;
  }
  return hour < 24 && minute < 60 ? { hour, minute } : null;
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * When a schedule runs, from the user's words, in `timezone` (never UTC unless that is the zone). The recurrence is
 * parseRecurrenceText's, or weekly for a repeated weekday ("every monday", "mondays", "har somvar"), or monthly for
 * a day of the month in a monthly request ("on the 1st of every month"). The first run, in this order: a date
 * (2026-12-07), a relative start (parseRelativeStartLocal), a weekday (its next date), a day of the month,
 * today / tomorrow, or a time alone (today if still ahead, else tomorrow). A day without a time runs at 09:00, as
 * everywhere else in the app; no day and no time is null, and nothing is made up. A repeat no recurrence expresses
 * (an ordinal weekday, every other week) is `unsupported`, with a fixed question, never squeezed into the nearest kind.
 */
export function parseScheduleWhen(text: string, timezone: string, nowMs = Date.now()): ScheduleWhen {
  const unsupported = unsupportedRepeat(text);
  if (unsupported) return { recurrence: null, startLocal: null, unsupported };
  const low = text.toLowerCase().replace(/(\d{4}-\d{2}-\d{2})t(?=\d)/g, "$1 ");
  const time = timeOfDay(low);
  const weekday = WEEKDAY_RE.exec(low);
  const monthDay = /\bmonth/.test(low) ? MONTH_DAY_RE.exec(low) : null;
  const repeatedWeekday = weekday !== null && (weekday[2] !== undefined || /\b(?:every|each|har)\s+$/.test(low.slice(0, weekday.index)));
  const recurrence = parseRecurrenceText(text) ?? (repeatedWeekday ? "weekly" : monthDay ? "monthly" : null);

  const rel = parseRelativeStartLocal(text, timezone, nowMs);
  if (rel && !DATE_RE.test(low)) return { recurrence, startLocal: rel };

  const now = parseStartLocal(formatLocalInZone(nowMs, timezone));
  const at = time ?? { hour: 9, minute: 0 };
  const ahead = (y: number, mo: number, d: number) =>
    Date.UTC(y, mo - 1, d, at.hour, at.minute) > Date.UTC(now.year, now.month - 1, now.day, now.hour, now.minute);
  const dayOf = (offset: number) => {
    const d = new Date(Date.UTC(now.year, now.month - 1, now.day + offset));
    return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate() };
  };

  let date: { y: number; mo: number; d: number } | null = null;
  const iso = DATE_RE.exec(low);
  if (iso) date = { y: Number(iso[1]), mo: Number(iso[2]), d: Number(iso[3]) };
  else if (weekday) {
    const want = WEEKDAY_INDEX.find(([re]) => re.test(weekday[1]!))![1];
    const today = new Date(Date.UTC(now.year, now.month - 1, now.day)).getUTCDay();
    let offset = (want - today + 7) % 7;
    const first = dayOf(offset);
    if (offset === 0 && !ahead(first.y, first.mo, first.d)) offset = 7;
    date = dayOf(offset);
  } else if (monthDay) {
    const day = Number(monthDay[1]);
    for (let k = 0; k < 13 && !date; k++) {
      const y = now.year + Math.floor((now.month - 1 + k) / 12);
      const mo = ((now.month - 1 + k) % 12) + 1;
      if (day >= 1 && day <= daysInMonth(y, mo) && ahead(y, mo, day)) date = { y, mo, d: day };
    }
  } else if (/\btomorrow\b/.test(low)) date = dayOf(1);
  else if (/\btoday\b/.test(low)) date = dayOf(0);
  else if (time) {
    const today = dayOf(0);
    date = ahead(today.y, today.mo, today.d) ? today : dayOf(1);
  }
  if (!date) return { recurrence, startLocal: null };

  const startLocal = `${date.y}-${pad(date.mo)}-${pad(date.d)}T${pad(at.hour)}:${pad(at.minute)}`;
  try {
    parseStartLocal(startLocal);
  } catch {
    return { recurrence, startLocal: null };
  }
  return { recurrence, startLocal };
}

export interface RecurrenceRule {
  recurrence: Recurrence;
  /** Local wall-clock start, "YYYY-MM-DDTHH:MM". */
  startLocal: string;
  /** IANA time zone, e.g. "Europe/Berlin". */
  timezone: string;
  /** Monthly only: the day of month to keep (defaults to the start's day). */
  anchorDay?: number;
}

export interface LocalDateTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
}

export interface Occurrence {
  index: number;
  /** UTC instant, Unix milliseconds. */
  at: number;
}

export type Arrival = "future" | "due" | "missed" | "skipped";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Longest grace for a one-time payment (there is no next occurrence to bound it). */
export const MAX_ONCE_GRACE_MS = 7 * DAY;
const START_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const ZONE_RE = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    formatters.set(timezone, f);
  }
  return f;
}

/** Throws unless `timezone` is an IANA zone name Intl knows (offsets like "+05:00" are refused). */
export function assertTimezone(timezone: string): void {
  if (typeof timezone !== "string" || !ZONE_RE.test(timezone)) {
    throw new Error("Time zone must be an IANA name such as Europe/Berlin or America/New_York.");
  }
  try {
    formatter(timezone);
  } catch {
    throw new Error(`Unknown time zone '${timezone}'. Use an IANA name such as Europe/Berlin.`);
  }
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Parses and checks "YYYY-MM-DDTHH:MM" (a real calendar date, years 2000-2199). */
export function parseStartLocal(startLocal: string): LocalDateTime {
  const m = typeof startLocal === "string" ? START_RE.exec(startLocal) : null;
  if (!m) throw new Error("Start must be a local date and time like 2026-12-01T09:00.");
  const [year, month, day, hour, minute] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (year < 2000 || year > 2199 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || hour > 23 || minute > 59) {
    throw new Error(`'${startLocal}' is not a real date and time.`);
  }
  return { year, month, day, hour, minute };
}

const asUtc = (l: LocalDateTime) => Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute);

/** Wall-clock fields of `instant` in `timezone` (minute precision). */
export function wallClock(instant: number, timezone: string): LocalDateTime {
  const parts = formatter(timezone).formatToParts(new Date(instant));
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
}

/** The zone's UTC offset at `instant`, in ms (local = UTC + offset). */
function offsetAt(instant: number, timezone: string): number {
  return asUtc(wallClock(instant, timezone)) - Math.floor(instant / MINUTE) * MINUTE;
}

/**
 * The UTC instant of a local wall-clock time. A repeated time returns its first instant; a
 * nonexistent time keeps the offset from before the transition, i.e. moves forward by the gap.
 */
export function localToUtc(local: LocalDateTime, timezone: string): number {
  const wall = asUtc(local);
  const before = offsetAt(wall - DAY, timezone);
  const after = offsetAt(wall + DAY, timezone);
  const valid = [...new Set([wall - before, wall - after])]
    .filter((t) => asUtc(wallClock(t, timezone)) === wall)
    .sort((a, b) => a - b);
  return valid[0] ?? wall - before;
}

function addDays(l: LocalDateTime, days: number): LocalDateTime {
  const d = new Date(Date.UTC(l.year, l.month - 1, l.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: l.hour, minute: l.minute };
}

function addMinutes(l: LocalDateTime, minutes: number): LocalDateTime {
  const d = new Date(Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute + minutes));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

/** Validates a whole rule (start, zone, recurrence, anchor day). Returns the parsed start. */
export function validateRule(rule: RecurrenceRule): LocalDateTime {
  if (!isRecurrence(rule.recurrence)) throw new Error(`Recurrence must be one of ${RECURRENCES.join(", ")} or every:<N>m.`);
  assertTimezone(rule.timezone);
  const start = parseStartLocal(rule.startLocal);
  if (rule.anchorDay !== undefined) {
    if (!Number.isInteger(rule.anchorDay) || rule.anchorDay < 1 || rule.anchorDay > 31) throw new Error("Anchor day must be 1-31.");
    if (rule.recurrence === "monthly" && rule.anchorDay !== start.day) throw new Error("A monthly schedule's anchor day must be its start day.");
  }
  return start;
}

/** Local wall-clock time of occurrence `index`, or null if there is none (a one-time schedule). */
export function occurrenceLocal(rule: RecurrenceRule, index: number): LocalDateTime | null {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("Occurrence index must be a non-negative integer.");
  const start = validateRule(rule);
  switch (rule.recurrence) {
    case "once":
      return index === 0 ? start : null;
    case "daily":
      return addDays(start, index);
    case "weekly":
      return addDays(start, 7 * index);
    case "monthly": {
      const months = start.month - 1 + index;
      const year = start.year + Math.floor(months / 12);
      const month = (months % 12) + 1;
      const anchor = rule.anchorDay ?? start.day;
      return { ...start, year, month, day: Math.min(anchor, daysInMonth(year, month)) };
    }
  }
  const mins = parseCustomMinutes(rule.recurrence);
  return mins !== null ? addMinutes(start, index * mins) : null;
}

export function occurrenceAt(rule: RecurrenceRule, index: number): number | null {
  const local = occurrenceLocal(rule, index);
  return local && localToUtc(local, rule.timezone);
}

/** Up to `count` occurrences from `fromIndex`, stopping after `notAfter` (the authorization's end). */
export function nextOccurrences(rule: RecurrenceRule, fromIndex: number, count: number, notAfter = Number.POSITIVE_INFINITY): Occurrence[] {
  if (!Number.isInteger(count) || count < 1 || count > 1000) throw new Error("count must be 1-1000.");
  const out: Occurrence[] = [];
  for (let index = fromIndex; out.length < count; index++) {
    const at = occurrenceAt(rule, index);
    if (at === null || at > notAfter) break;
    const previous = out[out.length - 1];
    if (previous && at <= previous.at) throw new Error("Occurrences are not increasing; refusing this schedule.");
    out.push({ index, at });
  }
  return out;
}

/** The shortest real time between two occurrences (a DST day has 23 hours, February 28 days). */
export function minPeriodMs(recurrence: Recurrence): number | null {
  switch (recurrence) {
    case "once":
      return null;
    case "daily":
      return 23 * HOUR;
    case "weekly":
      return 7 * DAY - HOUR;
    case "monthly":
      return 28 * DAY - HOUR;
  }
  const mins = parseCustomMinutes(recurrence);
  if (mins === null) return null;
  const raw = mins * MINUTE;
  return mins >= 120 ? raw - HOUR : raw;
}

/** Grace is required, positive, a whole number of ms, and shorter than one period. */
export function validateGrace(recurrence: Recurrence, graceMs: number): void {
  const period = minPeriodMs(recurrence);
  const minGrace = period !== null && period < 2 * MINUTE ? 10_000 : MINUTE;
  if (!Number.isSafeInteger(graceMs) || graceMs < minGrace) throw new Error(`Grace window must be at least ${minGrace / 1000} seconds (in milliseconds).`);
  if (period !== null && graceMs >= period) throw new Error(`Grace window must be shorter than one ${recurrence} period (${period} ms).`);
  if (period === null && graceMs > MAX_ONCE_GRACE_MS) throw new Error(`Grace window for a one-time payment must be at most ${MAX_ONCE_GRACE_MS} ms.`);
}

/** Where an occurrence at `at` stands at `now`. */
export function classifyOccurrence(at: number, graceMs: number, now: number, paused: boolean): Arrival {
  if (at > now) return "future";
  if (paused) return "skipped";
  return now < at + graceMs ? "due" : "missed";
}

export interface DueOccurrence extends Occurrence {
  arrival: Exclude<Arrival, "future">;
}

/**
 * Every occurrence from `fromIndex` that is at or before `now` (up to `limit`), classified,
 * plus the next one after them (null when the schedule ends, or ends before `notAfter`).
 */
export function dueOccurrences(
  rule: RecurrenceRule,
  opts: { fromIndex: number; now: number; graceMs: number; paused: boolean; notAfter?: number; limit?: number },
): { items: DueOccurrence[]; next: Occurrence | null } {
  const limit = opts.limit ?? 500;
  const notAfter = opts.notAfter ?? Number.POSITIVE_INFINITY;
  const items: DueOccurrence[] = [];
  let index = opts.fromIndex;
  for (;;) {
    const at = occurrenceAt(rule, index);
    if (at === null || at > notAfter) return { items, next: null };
    const arrival = classifyOccurrence(at, opts.graceMs, opts.now, opts.paused);
    if (arrival === "future" || items.length >= limit) return { items, next: { index, at } };
    items.push({ index, at, arrival });
    index++;
  }
}
