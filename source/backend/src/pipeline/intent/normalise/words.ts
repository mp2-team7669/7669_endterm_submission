/**
 * Step 5 of the normaliser (Python _word_fixes): strip punctuation and emoji, expand slang,
 * fix typos of domain words. Runs on lowercased text; placeholders pass through untouched.
 * Offsets aren't tracked here: every entity already exists.
 */
import { isAlnum, isAlpha, pyLen, pySplit } from "./pyre";
import { RULES, fuzzyMaxDist } from "./rules";
import { isPua } from "./tracked";
import type { NormaliseFlags } from "./types";

/** Optimal string alignment distance (rapidfuzz OSA): insert, delete, substitute, swap two adjacent letters. */
export function osaDistance(a: readonly string[], b: readonly string[]): number {
  const n = a.length;
  const m = b.length;
  const d: number[][] = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[n]![m]!;
}

/** Indel distance (rapidfuzz Indel): insertions and deletions only = len(a) + len(b) - 2·LCS. */
export function indelDistance(a: readonly string[], b: readonly string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    }
    prev = cur;
  }
  return a.length + b.length - 2 * prev[b.length]!;
}

/** Python _is_inflection: "approve" vs "approved" is a real word form, not a typo. */
function isInflection(a: string, b: string): boolean {
  const [short, long] = pyLen(b) < pyLen(a) ? [b, a] : [a, b]; // stable, like sorted(key=len)
  return long.startsWith(short) && RULES.inflections.has(long.slice(short.length));
}

/** The closest domain word within the allowed distance, or null. Same tie-break as Python. */
function fuzzyFix(w: string): string | null {
  const wc = [...w];
  let best: string | null = null;
  let bestD = Infinity;
  let bestI = Infinity;
  for (const v of RULES.domainVocab) {
    const vc = [...v];
    if (vc[0] !== wc[0] || Math.abs(vc.length - wc.length) > 2) continue;
    if (isInflection(w, v)) continue;
    const d = osaDistance(wc, vc);
    const ind = indelDistance(wc, vc);
    // key (d, indel, v); domainVocab is sorted, so the first of equal keys wins
    if (d < bestD || (d === bestD && ind < bestI)) {
      best = v;
      bestD = d;
      bestI = ind;
    }
  }
  return best !== null && bestD <= fuzzyMaxDist(wc.length) ? best : null;
}

export function wordFixes(lowered: string, flags: NormaliseFlags): string {
  // strip punctuation/emoji; keep letters, digits, apostrophes, '?', placeholders
  let t = "";
  for (const c of lowered) t += isAlnum(c) || c === "'" || c === "?" || c === " " || c === "\n" || isPua(c) ? c : " ";
  t = t.replace(/\?+/g, " ? ");

  const out: string[] = [];
  const fixes: [string, string][] = [];
  for (let w of pySplit(t)) {
    if (isPua(w) || w === "?") {
      out.push(w);
      continue;
    }
    w = w.replace(/([a-z])\1{2,}/g, "$1$1"); // "pleaseeee" -> "pleasee"
    let slang = RULES.slang.get(w);
    if (slang !== undefined) {
      out.push(slang);
      continue;
    }
    w = w.replaceAll("'", "");
    slang = RULES.slang.get(w);
    if (slang !== undefined) {
      out.push(slang);
      continue;
    }
    if (
      RULES.fuzzy.enabled &&
      isAlpha(w) &&
      pyLen(w) >= RULES.fuzzy.minLen &&
      !RULES.domainVocabSet.has(w) &&
      !RULES.protectedWords.has(w)
    ) {
      const best = fuzzyFix(w);
      if (best !== null) {
        fixes.push([w, best]);
        w = best;
      }
    }
    out.push(w);
  }
  if (fixes.length > 0) flags.fuzzy_corrections = fixes;
  return out.join(" ");
}
