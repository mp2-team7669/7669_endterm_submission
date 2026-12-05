/**
 * Building blocks that make JavaScript regexes behave like Python's `re` on str patterns.
 *
 * Python's \w, \d, \s and \b are Unicode-aware; JavaScript's are ASCII-only (even with /u).
 * Every pattern in the normaliser is written with these instead of the JS shorthands.
 */

/** Python str.isspace() / re \s. JS \s adds U+FEFF and lacks U+001C–U+001F and U+0085. */
const SPACE_CLASS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
/** Python \w: str.isalnum() or "_". For use inside a character class. */
export const W_CLASS = "\\p{L}\\p{N}_";
/** Python \s. */
export const S = `[${SPACE_CLASS}]`;
/** Python \S. */
export const NOT_S = `[^${SPACE_CLASS}]`;
/** Python \d: a decimal digit in any script (Nd), e.g. "५". */
export const D = "\\p{Nd}";
/** Python \b: between a \w and a non-\w, or at an edge next to a \w. */
export const B = `(?:(?<=[${W_CLASS}])(?![${W_CLASS}])|(?<![${W_CLASS}])(?=[${W_CLASS}]))`;

const SPACE_RE = new RegExp(`^${S}$`, "u");
const SPACE_RUN_G = new RegExp(`${S}+`, "gu");
const EDGE_SPACE_G = new RegExp(`^${S}+|${S}+$`, "gu");
const ALNUM_RE = /^[\p{L}\p{N}]$/u;
const ALPHA_WORD_RE = /^\p{L}+$/u;

/** Python c.isspace() for one character. */
export const isSpace = (c: string): boolean => SPACE_RE.test(c);
/** Python c.isalnum() for one code point. */
export const isAlnum = (c: string): boolean => ALNUM_RE.test(c);
/** Python w.isalpha(): non-empty and every code point is a letter. */
export const isAlpha = (w: string): boolean => ALPHA_WORD_RE.test(w);
/** Python s.strip(). */
export const pyStrip = (s: string): string => s.replace(EDGE_SPACE_G, "");
/** Python s.split() (no argument). */
export const pySplit = (s: string): string[] => {
  const t = pyStrip(s);
  return t === "" ? [] : t.split(SPACE_RUN_G);
};
/** Python len(): code points, not UTF-16 units. */
export const pyLen = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

/**
 * Python re.IGNORECASE also matches İ (U+0130) and ı (U+0131) against i; JS /iu does not.
 * (Both handle ſ and the Kelvin sign.) Case-insensitive patterns run on this shadow string,
 * which has the same length, and values are read from the real string.
 */
export const ignoreCaseShadow = (s: string): string => s.replace(/[İı]/g, "i");

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
