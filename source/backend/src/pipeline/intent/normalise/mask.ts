// @pipeline masking
/**
 * Steps 1–4 of the normaliser: mask identifiers, time expressions, amounts and tickers.
 *
 * Each pattern is a line-by-line translation of the Python reference (paws_normalise.py), with
 * \w \d \s \b replaced by the Unicode-aware versions in pyre.ts. Case-insensitive patterns
 * (Python re.I) run on ignoreCaseShadow() so İ and ı match i, as in Python.
 * The order of the steps and of the alternatives inside each pattern matters; keep it.
 */
import { B, D, NOT_S, S, W_CLASS, escapeRegex, ignoreCaseShadow, isSpace } from "./pyre";
import { RULES, type EntityType } from "./rules";
import { Masker, PUA_CLASS, replaceTracked, type Match, type Span, type Tracked } from "./tracked";

// ---------- building blocks (Python _WEEKDAY, _MONTH, _UNIT, _ORD) ----------
const WEEKDAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?";
const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|" +
  "aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const UNIT = "(?:sec(?:ond)?|min(?:ute)?|hr|hour|day|week|month|year|yr)s?";
const ORD = `${D}{1,2}(?:st|nd|rd|th)`;

const re = (source: string, ignoreCase = false) => ({ regex: new RegExp(source, ignoreCase ? "giu" : "gu"), ignoreCase });
type Pattern = ReturnType<typeof re>;

// ---------- identifiers ----------
const RE_URL = re(`${B}https?://${NOT_S}+|${B}www\\.${NOT_S}+`, true);
const RE_TXHASH = re(`${B}0x[0-9a-fA-F]{64}${B}`);
const RE_ADDR = re(`${B}0x[0-9a-fA-F]{40}${B}`);
const RE_ADDR_CUT = re(`${B}0x[0-9a-fA-F]{2,8}(?:…|\\.{2,3})[0-9a-fA-F]{2,8}${B}`); // 0xab…12ef
const RE_HEX = re(`${B}0x[0-9a-fA-F]{6,}${B}`); // wrong-length hex: still mask it
const RE_ENS = re(`${B}(?:[a-z0-9-]+\\.)+eth${B}`, true);

// ---------- time ("RECUR" stays separate from "TIME": "every friday" vs "on friday") ----------
const RE_RECUR = re(
  [
    `${B}every${S}+(?:other${S}+|single${S}+)?(?:${D}+${S}+)?(?:${UNIT}|${WEEKDAY}s?|weekday|weekend|morning|evening|night|${ORD})(?:${S}+of${S}+(?:the${S}+)?(?:every${S}+)?month)?`,
    `${B}each${S}+(?:${UNIT}|${WEEKDAY}|month|week)`,
    `${B}per${S}+(?:day|week|month|year)${B}`,
    `${B}(?:once|twice|thrice|${D}+${S}+times)${S}+(?:a|per|every)${S}+(?:day|week|month|year)${B}`,
    `${B}(?:daily|weekly|monthly|hourly|yearly|annually|fortnightly|bi-?weekly|bi-?monthly|quarterly)${B}`,
    `${B}(?:on${S}+)?${WEEKDAY}s${B}`, // "mondays" = recurring
    `${B}(?:on${S}+)?(?:the${S}+)?${ORD}${S}+of${S}+(?:each|every)${S}+month${B}`,
  ].join("|"),
  true,
);

const RE_TIME = re(
  [
    `${B}${D}{4}-${D}{2}-${D}{2}(?:[t ]${D}{1,2}:${D}{2})?${B}`, // 2026-11-21
    `${B}${D}{1,2}[/.-]${D}{1,2}[/.-]${D}{2,4}${B}`, // 21/11/2026
    `${B}${MONTH}${S}+${D}{1,2}(?:st|nd|rd|th)?(?:,?${S}+${D}{4})?${B}`, // nov 21, 2026
    `${B}(?:the${S}+)?(?:${ORD}|${D}{1,2})${S}+(?:of${S}+)?${MONTH}${B}(?:${S}+${D}{4})?`,
    `${B}(?:the${S}+)?${ORD}${B}`,
    `${B}${D}{1,2}(?::${D}{2})?${S}*(?:am|pm)${B}`,
    `${B}${D}{1,2}:${D}{2}${B}`,
    `${B}(?:noon|midnight)${B}`,
    `${B}(?:today|tonight|tomorrow|tmrw|tmr|yesterday|day after tomorrow)${B}`,
    `${B}(?:next|this|last|coming|previous|past)${S}+(?:${UNIT}|${WEEKDAY}|weekend)${B}`,
    `${B}(?:in|for|after|within|over)${S}+(?:the${S}+)?(?:next|last|past${S}+)?${S}*${D}+${S}+${UNIT}${B}`,
    `${B}(?:last|past|next)${S}+${D}+${S}+${UNIT}${B}`,
    `${B}${D}+${S}+${UNIT}${S}+ago${B}`,
    `${B}${WEEKDAY}${B}`,
    `${B}(?:this|tomorrow|tonight)${S}+(?:morning|afternoon|evening|night)${B}`,
  ].join("|"),
  true,
);

// ---------- amounts (after time, so "9am" / "21/11" aren't amounts) ----------
const NUM = `${D}+(?:\\.${D}+)?e${D}+|${D}{1,3}(?:,${D}{3})+(?:\\.${D}+)?|${D}+(?:\\.${D}+)?|\\.${D}+`; // 1e18 | 1,250.5 | 0.5 | .25
const RE_FIAT_PREFIX = re(`(?<![${W_CLASS}.])([$€£₹])${S}?(${NUM})(?:${S}?([kKmM])(?![a-zA-Z]))?`);
const RE_PERCENT = re(`(?<![${W_CLASS}.])(${NUM})${S}?%`);
const RE_AMT = re(`(?<![${W_CLASS}.${PUA_CLASS}])(?:${NUM})(?:${S}?[kKmM](?![a-zA-Z]))?`);

// ---------- tickers ----------
const RE_ALIAS = re(`${B}(?:${RULES.tickerAliases.map(escapeRegex).join("|")})${B}`, true);
const RE_WORD6 = re(`(\\$)?${B}([A-Za-z]{2,6})${B}`);

// ---------- helpers ----------

function apply(t: Tracked, p: Pattern, fn: (m: Match) => string | undefined): Tracked {
  return replaceTracked(t, p.regex, fn, p.ignoreCase ? ignoreCaseShadow(t.s) : t.s);
}

/** A match always contains source text; the fallback only guards the type. */
const spanOrZero = (m: Match): Span => m.span ?? [0, 0];

/** Python: f" {M.new(typ, value)}{suffix} ". Undefined (keep the text) if placeholders ran out. */
function placeholder(M: Masker, type: EntityType, m: Match, suffix = ""): string | undefined {
  const ch = M.new(type, m.text, spanOrZero(m));
  return ch === null ? undefined : ` ${ch}${suffix} `;
}

/** Python M.sub(pattern, typ, text). */
const maskAll = (t: Tracked, M: Masker, p: Pattern, type: EntityType) => apply(t, p, (m) => placeholder(M, type, m));

// ---------- steps ----------

/** 1) structured identifiers (order matters: longest / most specific first) */
export function maskIdentifiers(t: Tracked, M: Masker): Tracked {
  t = maskAll(t, M, RE_URL, "URL");
  t = maskAll(t, M, RE_TXHASH, "TXHASH");
  t = maskAll(t, M, RE_ADDR, "ADDR");
  t = maskAll(t, M, RE_ADDR_CUT, "ADDR");
  t = maskAll(t, M, RE_HEX, "HEX");
  return maskAll(t, M, RE_ENS, "ENS");
}

/** 2) time expressions, then merge runs like "every friday at 9am" into one */
export function maskTime(t: Tracked, M: Masker): Tracked {
  t = maskAll(t, M, RE_RECUR, "RECUR");
  t = maskAll(t, M, RE_TIME, "TIME");
  return mergeTimeRuns(t, M);
}

/** Python _merge_time_runs: RECUR wins over TIME. Case-sensitive, as in Python ("At" doesn't join). */
function mergeTimeRuns(t: Tracked, M: Masker): Tracked {
  const chars = M.charsOfType(["TIME", "RECUR"]);
  if (chars.length < 2) return t;
  const ph = `[${chars.join("")}]`; // private-use characters are never special in a class
  const run = new RegExp(`${ph}(?:${S}*(?:,|at|on|from|starting|by)?${S}*${ph})+`, "gu");
  const PUA_G = new RegExp(`[${PUA_CLASS}]`, "g");
  return replaceTracked(t, run, (m) => {
    const parts = (m.text.match(PUA_G) ?? []).map((c) => M.get(c)!);
    const type: EntityType = parts.some((p) => p.type === "RECUR") ? "RECUR" : "TIME";
    const value = parts.map((p) => p.value).join(" ");
    const span: Span = [Math.min(...parts.map((p) => p.span[0])), Math.max(...parts.map((p) => p.span[1]))];
    const ch = M.new(type, value, span);
    return ch === null ? undefined : ` ${ch} `;
  });
}

/** 3) amounts: currency symbols and % become words, so "$50" and "50 usd" match */
export function maskAmounts(t: Tracked, M: Masker): Tracked {
  t = apply(t, RE_FIAT_PREFIX, (m) => placeholder(M, "AMT", m, ` ${RULES.fiatWords.get(m.groups[1]!)!}`));
  t = apply(t, RE_PERCENT, (m) => placeholder(M, "AMT", m, " percent"));
  return maskAll(t, M, RE_AMT, "AMT");
}

/** Python: before.split()[-1].lower(), without splitting the whole prefix each time. */
function previousWord(s: string, end: number): string {
  let i = end;
  while (i > 0 && isSpace(s[i - 1]!)) i--;
  let j = i;
  while (j > 0 && !isSpace(s[j - 1]!)) j--;
  return s.slice(j, i).toLowerCase();
}

/** Python t[:end].rstrip()[-1:]: the last non-space character before `end` (only used to find placeholders). */
function previousChar(s: string, end: number): string {
  let i = end;
  while (i > 0 && isSpace(s[i - 1]!)) i--;
  return i > 0 ? s[i - 1]! : "";
}

const isUpperAscii = (w: string) => /^[A-Z]+$/.test(w); // w is [A-Za-z]{2,6}: Python w.isupper()

/** 4) tickers, BEFORE lowercasing: capitals tell "LINK" from "link" */
export function maskTickers(t: Tracked, M: Masker): Tracked {
  t = maskAll(t, M, RE_ALIAS, "TOKEN");
  return apply(t, RE_WORD6, (m) => {
    const cash = m.groups[1];
    const w = m.groups[2]!;
    const up = w.toUpperCase();
    // PAWS change, mirrored in the Python reference: a $cashtag is a token only if it is a known
    // ticker or written in capitals ($WIF), so "$hello" stays a word.
    if (RULES.safeTickers.has(up) || (cash !== undefined && (RULES.ambiguousTickers.has(up) || isUpperAscii(w)))) {
      return placeholder(M, "TOKEN", m);
    }
    if (RULES.ambiguousTickers.has(up)) {
      const prev = previousChar(t.s, m.start);
      const afterAmount = prev !== "" && M.typ(prev) === "AMT";
      const prevWord = previousWord(t.s, m.start);
      if (isUpperAscii(w) || afterAmount || prevWord === "for" || prevWord === "into") return placeholder(M, "TOKEN", m);
    }
    return undefined;
  });
}
