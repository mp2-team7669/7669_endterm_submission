/**
 * Step 0 of the normaliser (Python _clean_unicode): NFKC, zero-width removal, look-alike
 * letters, control characters. Every step keeps the source map so offsets survive.
 */
import { RULES } from "./rules";
import { PUA_CLASS, TrackedBuilder, fromRaw, spanOf, type Tracked } from "./tracked";
import type { NormaliseFlags } from "./types";

const PUA_G = new RegExp(`[${PUA_CLASS}]`, "g");
const WORD_G = /[\p{L}\p{N}_]+/gu; // Python \w+
const MARK_RE = /^\p{M}$/u;
const CONTROL_RE = /^\p{Cc}$/u;

const isJamo = (cp: number) =>
  (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x3131 && cp <= 0x318e) || (cp >= 0xa960 && cp <= 0xa97f) || (cp >= 0xd7b0 && cp <= 0xd7ff);
const isHangulSyllable = (cp: number) => cp >= 0xac00 && cp <= 0xd7a3;

/**
 * NFKC that keeps sources. The text is cut into segments that NFKC cannot join across
 * (a base character plus its combining marks; runs of Hangul jamo), each segment is
 * normalised on its own, and its output maps to the segment's span. If the pieces don't add
 * up to the whole-string NFKC (some rare composition we didn't anticipate), the output is
 * still exact and every character maps to the whole input: offsets get coarse, never wrong.
 */
function nfkcTracked(t: Tracked, whole: string): Tracked {
  const b = new TrackedBuilder();
  let segStart = 0;
  let prevCp = -1;
  const flush = (to: number) => {
    if (to <= segStart) return;
    b.mapped(t.s.slice(segStart, to).normalize("NFKC"), spanOf(t, segStart, to) ?? [0, 0]);
    segStart = to;
  };
  for (let i = 0; i < t.s.length; ) {
    const cp = t.s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const joins = MARK_RE.test(ch) || (isJamo(cp) && prevCp >= 0 && (isJamo(prevCp) || isHangulSyllable(prevCp)));
    if (!joins) flush(i);
    prevCp = cp;
    i += ch.length;
  }
  flush(t.s.length);
  const out = b.build();
  if (out.s === whole) return out;
  const coarse = new TrackedBuilder();
  coarse.mapped(whole, spanOf(t, 0, t.s.length) ?? [0, 0]);
  return coarse.build();
}

/** Python: "a" <= c.lower() <= "z" (string comparison on the full lowercase mapping). */
function looksLatin(c: string): boolean {
  const l = c.toLowerCase();
  return "a" <= l && l <= "z";
}

export function cleanUnicode(raw: string, flags: NormaliseFlags): Tracked {
  // TypeScript only: the Python reference uses private-use characters as placeholders and
  // crashes (KeyError) when the input already contains one. Here they become spaces first.
  const input = raw.replace(PUA_G, " ");
  let t: Tracked = { ...fromRaw(raw), s: input };

  const nfkc = input.normalize("NFKC");
  if (nfkc !== input) flags.nfkc_changed = true;
  t = nfkcTracked(t, nfkc);

  // zero-width characters are removed (often used to break keyword filters)
  const zw = new TrackedBuilder();
  let removed = false;
  let runStart = 0;
  for (let i = 0; i < t.s.length; i++) {
    if (RULES.zeroWidth.has(t.s[i]!)) {
      zw.copy(t, runStart, i);
      runStart = i + 1;
      removed = true;
    }
  }
  if (removed) {
    zw.copy(t, runStart, t.s.length);
    t = zw.build();
    flags.zero_width_removed = true;
  }

  // Look-alikes: only in words that MIX Latin with look-alike letters (a fully Russian or
  // Greek sentence is left alone). Every mapping is one BMP character to one, so the
  // source map is unchanged.
  const replaced: [string, string][] = [];
  const mapped = t.s.replace(WORD_G, (w) => {
    const chars = [...w];
    if (chars.some((c) => RULES.confusables.has(c)) && chars.some(looksLatin)) {
      const next = chars.map((c) => RULES.confusables.get(c) ?? c).join("");
      replaced.push([w, next]);
      return next;
    }
    return w;
  });
  if (replaced.length > 0) flags.confusables_replaced = replaced;

  // control characters (except tab and newline) become spaces, one for one
  let s = "";
  for (const c of mapped) s += CONTROL_RE.test(c) && c !== "\t" && c !== "\n" ? " " : c;
  return { s, start: t.start, end: t.end };
}
