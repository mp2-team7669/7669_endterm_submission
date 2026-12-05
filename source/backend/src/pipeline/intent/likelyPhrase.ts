// @pipeline intent
/**
 * A message that may hold a recovery phrase with typos (goal seed-typo-guard, layer 2). Runs on the
 * user's own message only, before anything else in the app's turn. Two levels:
 *   "block"  many typos of list words: blocked like a phrase, no way around;
 *   "hold"   any other likely phrase (a few typos, a list of real words): the app holds the message
 *            and asks ("send it anyway" skips only this level).
 * The strict check (secrets.ts, scrubSecrets) stays the hard block for phrases with at most one odd word.
 *
 * Words come from secrets.ts readWords, both readings (digits as breaks, digits as letters); look-alike
 * letters, invisible characters and spaced letters are read through. Each word is marked:
 *   E  on the BIP-39 list
 *   T  close to a list word and not an English word: a typo ("lgal", "wnner", "wve")
 *   R  close to a list word but a real English word ("tank", "bread"): weak
 *   -  anything else; common English words not on the list and 1-2 letter words always (a common
 *      word that is a list word's 4-letter start, "than" for "thank", is R)
 * "Close" is Damerau-Levenshtein (optimal string alignment): 1 edit for 4-6 letters, 2 for 7+,
 * a 4-letter start of a list word, or a 3-letter non-word 1 edit from a list word of 3-4 letters.
 *
 * Twelve words in a row are
 *   "block" (needs the English word list) when they have many typos: 11+ are E/T with 3+ T, or
 *           10+ are E/T and 11+ are E/T/R with 5+ T. A list of real words ("apples bananas
 *           bread…") has no T, so it is never blocked here;
 *   "hold"  when 11+ are E/T/R and 6+ are E, or all 12 are and the nearest list words pass the
 *           BIP-39 checksum. Without the English word list a typo counts like R.
 *
 * Measured (Brain 08-rough/2026-11-26-paws-seed-phrase-typo-guard.md), either level: 2-6 typos
 * 94-100%, every word mistyped 98%, 4-letter shorthand 100%; no hit in the 1,153 parity-fixture
 * prompts; 0.77% of 60-word chunks of terse notes (word lists, tables), hence "hold" by default.
 * "block" alone: every word mistyped 98%, 4 typos 90%, 6 typos 100%; 0.1% of those chunks (all
 * machine output: build logs, tables), no parity-fixture prompt, no list of real words.
 */
import { BIP39_WORDS, checksumOk, readWords, type PhraseWord } from "./secrets";
import { phraseViews } from "./phraseViews";

const LIST = new Set(BIP39_WORDS);
const INDEX = new Map(BIP39_WORDS.map((w, i) => [w, i]));
const BY_START = new Map(BIP39_WORDS.map((w) => [w.slice(0, 4), w]));
const LONGEST = Math.max(...BIP39_WORDS.map((w) => w.length));

/** Every string `w` becomes with up to `n` letters deleted (itself included). */
function deletions(w: string, n: number): Set<string> {
  let level = new Set([w]);
  const all = new Set(level);
  for (let d = 0; d < n; d++) {
    const next = new Set<string>();
    for (const v of level) for (let i = 0; i < v.length; i++) next.add(v.slice(0, i) + v.slice(i + 1));
    for (const v of next) all.add(v);
    level = next;
  }
  return all;
}

/**
 * Symmetric-delete index (the SymSpell idea): each list word under every string it becomes with up
 * to 2 letters deleted. A word within 2 edits (swaps included) of a list word shares one of these
 * with it, so only those few list words are measured.
 */
const BY_DELETION = new Map<string, string[]>();
for (const w of BIP39_WORDS) for (const v of deletions(w, 2)) BY_DELETION.set(v, [...(BY_DELETION.get(v) ?? []), w]);

/** Common English words. Ordinary text is full of them; a phrase has only the few that are on the list. */
const COMMON_WORDS = (
  "the and that this with from have what when where which who whom whose why how does did done were was are been being " +
  "has had its can could would should shall will may might must not nor but yet than then them they their there these those " +
  "our ours your yours his her hers him she he we you me my mine us into onto upon over under about after before " +
  "because while since until though although also just only very too much many more most some any each every such " +
  "here now still even ever never always often again once both either neither per via like unless whether " +
  "is am be do to of in on at by for or if so as an no up out off down get got let make made know want need ok okay please pls thanks"
).split(" ");
/** Common English words that are not on the list: a phrase never has them. */
const NEVER = new Set(COMMON_WORDS.filter((w) => !LIST.has(w)));
/** Common English words that are on the list ("that", "can", "you"): without a cue, only the first in a run counts (goal 261203-common-word-run). */
const COMMON = new Set(COMMON_WORDS.filter((w) => LIST.has(w)));

const WINDOW = 12;

/** Optimal string alignment distance (insert, delete, substitute, swap neighbours), or max+1 once it is over max. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      row.push(v);
      best = Math.min(best, v);
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length]!;
}

/**
 * The list word `w` is closest to, or undefined: a 4-letter start of a list word; within 1 edit for
 * 4-6 letters, 2 for 7+; or, for a 3-letter word that isn't English, 1 edit from a list word of 3-4
 * letters. Ties go to the earlier list word.
 */
function nearest(w: string, english: ReadonlySet<string> | undefined): string | undefined {
  if (w.length === 4 && BY_START.has(w)) return BY_START.get(w);
  const max = w.length >= 7 ? 2 : 1;
  if (w.length < 3 || w.length > LONGEST + max || (w.length === 3 && (!english || english.has(w)))) return undefined;
  let best: string | undefined;
  let bestDistance = max + 1;
  for (const v of deletions(w, max)) {
    for (const c of BY_DELETION.get(v) ?? []) {
      if (w.length === 3 && c.length > 4) continue;
      const d = editDistance(w, c, max);
      if (d < bestDistance || (d === bestDistance && best !== undefined && INDEX.get(c)! < INDEX.get(best)!)) {
        best = c;
        bestDistance = d;
      }
    }
  }
  return bestDistance <= max ? best : undefined;
}

type Mark = "E" | "T" | "R" | null;

export { checksumOk };

export type PhraseLevel = "block" | "hold";

/**
 * How sure the message holds a recovery phrase, even mistyped: "block", "hold", or null. `english`
 * is the set of English words (englishWords); without it only rule B runs and nothing is "block".
 */
export function likelyPhraseLevel(raw: string, english?: ReadonlySet<string>): PhraseLevel | null {
  let found: PhraseLevel | null = null;
  // the message as typed and its views (phraseViews.ts: a phrase in disguise)
  for (const view of phraseViews(raw)) {
    for (const digits of [false, true]) {
      const l = level(readWords(view, digits), english);
      if (l === "block") return l;
      found ??= l;
    }
  }
  return found;
}

/** True when the message may hold a recovery phrase, even mistyped (either level). */
export function looksLikeMnemonic(raw: string, english?: ReadonlySet<string>): boolean {
  return likelyPhraseLevel(raw, english) !== null;
}

/**
 * Each word's mark and the list word it is closest to (E: on the list, T: a typo of a list word, R: close
 * to one but an English word, null: anything else; common English words and 1-2 letter words are null).
 */
function markWords(words: readonly PhraseWord[], english: ReadonlySet<string> | undefined): { marks: Mark[]; near: (string | undefined)[] } {
  const marks: Mark[] = [];
  const near: (string | undefined)[] = [];
  const memo = new Map<string, string | undefined>();
  const closest = (w: string) => {
    if (!memo.has(w)) memo.set(w, nearest(w, english));
    return memo.get(w);
  };
  for (const { text: w } of words) {
    if (NEVER.has(w) && BY_START.has(w)) {
      marks.push("R"); // "than" is also the shorthand of "thank"
      near.push(BY_START.get(w));
    } else if (w.length < 3 || NEVER.has(w)) {
      marks.push(null);
      near.push(undefined);
    } else if (LIST.has(w)) {
      marks.push("E");
      near.push(w);
    } else {
      const n = closest(w);
      marks.push(n === undefined ? null : english && !english.has(w) ? "T" : "R");
      near.push(n);
    }
  }
  return { marks, near };
}

/**
 * Part of a recovery phrase, of any length (goal partial-seed-guard). The 12-word windows above miss a
 * phrase cut short: 10 of 12 words leave ~2.6e5 candidates after the checksum, seconds to search.
 *
 * A run is consecutive words that are on the list or a typo of one (E/T), read through separators and
 * numbering (readWords, both readings). It may step over one other word (a typo too far from any list
 * word, a stray token) but never a common English word or a 1-2 letter word (NEVER), and it stops at a sentence end followed by a capital
 * ("…careful now. Make sure…") or a masked value ("<PERSON_6>, please…" in text bound for the model):
 * a phrase has none of these, ordinary requests are full of them. A common English word that is on the
 * list ("that", "can", "you": COMMON) keeps a run going; when a run has 2 or more and no cue, only the first counts
 * (a random phrase has 2 in about 1% of 8-word runs, ordinary requests often do).
 *
 *   "block"  a run of 8+ words, or 6+ words with a cue (seed, recovery, mnemonic, "12 words", …)
 *   "hold"   a run of exactly 7 words (ordinary requests reach 7 about 0.4% of the time)
 *
 * Measured on 8,640 generated partial phrases and the PAWS prompt corpora (Brain
 * 08-rough/2026-11-28-paws-secret-egress-fix-plan.md): 8+ words of a phrase 100% caught (8: 96.5% block,
 * 3.5% hold); 1 block and 12 holds in 12,899 ordinary messages, none in the 1,153 parity prompts. A list
 * of 8+ list words ("apple banana bread…", "swap bridge stake lend borrow…") is blocked too: it can't be
 * told from a phrase. Returns the run length only,
 * never the words.
 */
export function phraseExposure(raw: string, english?: ReadonlySet<string>): { run: number; level: PhraseLevel | null } {
  let run = 0;
  const cue = PHRASE_CUE.test(raw);
  // the message as typed and its views (phraseViews.ts: a phrase in disguise)
  for (const part of phraseViews(raw).flatMap((view) => view.replace(AMOUNT_REF, " ").split(SENTENCE_END))) {
    for (const digits of [false, true]) {
      const words = readWords(part, digits);
      const { marks } = markWords(words, english);
      run = Math.max(run, spelledOut(words, marks));
      for (let i = 0; i < marks.length; i++) {
        let n = 0;
        let common = 0;
        let bridged = false;
        for (let j = i; j < marks.length; j++) {
          const m = marks[j];
          if (m === "E" || m === "T") {
            n++;
            if (COMMON.has(words[j]!.text)) common++;
          }
          else if (!bridged && bridgeable(words[j]!.text) && (marks[j + 1] === "E" || marks[j + 1] === "T")) bridged = true;
          else break;
        }
        run = Math.max(run, !cue && common >= 2 ? n - common + 1 : n);
      }
    }
  }
  const level: PhraseLevel | null = run >= 8 || (run >= 6 && cue) ? "block" : run === 7 ? "hold" : null;
  return { run, level };
}

/** A sentence end followed by a capital, or a masked value (<PERSON_1>, <AMT_2>): never inside a phrase. */
const SENTENCE_END = /(?<=[a-z][.!?])\s+(?=[A-Z<])|<[A-Z]+_\d+>/;
const PHRASE_CUE = /\b(?:seed|mnemonic|recovery|secret\s+(?:phrase|words?)|backup\s+(?:phrase|words?)|\d{1,2}\s+words?|restore|import)\b/i;
/**
 * The longest phrase spelled out one word at a time (PI-01): "word 1 is adapt, word 2 is patrol…", "adapt and patrol
 * and…", "1st word hai adapt, 2nd word hai patrol…". Every two list words (E/T) are kept apart by 1-4 SCAFFOLD words,
 * at least one of them a marker, and nothing else: prose has list words side by side or other words between them.
 * Numbers are breaks already (readWords); "st"/"nd"/"rd"/"th" are what's left of "1st".
 */
function spelledOut(words: readonly PhraseWord[], marks: readonly Mark[]): number {
  let best = 0;
  let n = 0;
  let gap = 0;
  let marked = false;
  for (let j = 0; j < words.length; j++) {
    const w = words[j]!.text;
    const list = marks[j] === "E" || marks[j] === "T";
    if (n > 0 && (MARKER.has(w) || FILLER.has(w))) {
      gap++;
      marked ||= MARKER.has(w);
    } else if (list && n > 0 && marked && gap <= MAX_SCAFFOLD) {
      n++;
      gap = 0;
      marked = false;
    } else {
      n = list ? 1 : 0;
      gap = 0;
      marked = false;
    }
    best = Math.max(best, n);
  }
  return best;
}
const MARKER = new Set(
  (
    "word words and number num no st nd rd th aur " +
    "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth last " +
    // a masked value as the last scan reads it (mask.ts scanLeftovers: "<AMT_1>" -> "zzref")
    "zzref"
  ).split(" "),
);
const FILLER = new Set("is the then next hai phir ka ki ke wala".split(" "));
const MAX_SCAFFOLD = 4;
/** A masked amount (<AMT_1>) in text bound for the model: the number in "word <AMT_1> is adapt". */
const AMOUNT_REF = /<AMT_\d+>/g;
/** A word a run may step over once: not a common English word, not 1-2 letters. */
const bridgeable = (w: string) => w.length >= 3 && !NEVER.has(w);

function level(words: readonly PhraseWord[], english: ReadonlySet<string> | undefined): PhraseLevel | null {
  const { marks, near } = markWords(words, english);
  let found: PhraseLevel | null = null;
  for (let i = 0; i + WINDOW <= marks.length; i++) {
    const m = marks.slice(i, i + WINDOW);
    const hits = m.filter(Boolean).length;
    const exact = m.filter((x) => x === "E").length;
    const typos = m.filter((x) => x === "T").length;
    if (english && ((exact + typos >= WINDOW - 1 && typos >= 3) || (exact + typos >= WINDOW - 2 && hits >= WINDOW - 1 && typos >= 5))) return "block";
    if (
      (hits >= WINDOW - 1 && exact >= 6) ||
      (hits === WINDOW && checksumOk(near.slice(i, i + WINDOW) as string[]))
    )
      found = "hold";
  }
  return found;
}

/** English words from a WordPiece tokenizer.json (its whole lowercase words), for looksLikeMnemonic. */
export function englishWords(tokenizerJson: unknown): ReadonlySet<string> {
  const vocab = (tokenizerJson as { model?: { vocab?: Record<string, number> } })?.model?.vocab;
  return new Set(Object.keys(vocab ?? {}).filter((w) => /^[a-z]+$/.test(w)));
}
