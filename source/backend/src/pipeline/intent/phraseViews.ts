// @pipeline intent
/**
 * Throwaway copies of a message ("views"), each undoing one way of disguising a recovery phrase, so the phrase
 * detectors (secrets.ts scrubSecrets, likelyPhrase.ts phraseExposure / likelyPhraseLevel) can read through it
 * (goal 261201-seed-onion-guard). A view is only ever looked at; it is never sent, stored or shown.
 *
 *   1. the message as typed
 *   2. long letter runs and runs of single letters, split into BIP-39 words:
 *        "xabandonabandon…aboutq"  -> "abandon abandon … about"   (up to 2 junk letters dropped, ends or inside)
 *        "a  b  a  n  d  o  n …"   -> "abandon …"                 (single letters with any spacing between them)
 *   3. view 2 without single-character fillers in a chain of list words, when there are 3+ of them:
 *        "abandon x abandon x abandon x …" -> "abandon abandon abandon …"
 *   5. a phrase cut into chunks (goal 261201-findings-fixes, B-19): "legalwinner thankyear, wavesausage xx …" ->
 *      "legal winner thank year wave sausage …" (see chunkGroups)
 *   4. a phrase found anywhere in a chain, behind any amount of junk, when its words pass the BIP-39 checksum
 *      (goal 261201-phrase-window):
 *        "xxxxxlegalwinner…yellow", "legalqzxwinnerqzx…", "l.e.g.a.l.w.i.n…" -> "legal winner … yellow"
 *
 * A chain is words joined by a single `.` `-` `_` `|`, or single (or spaced) letters 1-3 non-letters apart;
 * whitespace, `/` and `:` end it. View 4 reads a chain's stretches of list words (+4 a word, -1 a junk letter,
 * ending below 0, so junk outside a stretch costs nothing at any length) and keeps one only when 12-24 of its
 * words in a row pass the checksum: every real phrase does, glued English and URL slugs almost never. A chain too
 * long to be a word that can't be read that way is hidden by toLlm instead (hiddenRuns).
 *
 * Words are read with readWords (look-alike letters, accents and invisible characters read through). In views 2 and
 * 3, two- and three-letter words are never dropped (Hinglish "ko", tickers "eth"): only single characters count as junk.
 * Cost is linear: each run is split by a DP over its letters × the longest list word (8) × the junk allowance, and
 * runs longer than any phrase could be (MAX_RUN) are not split.
 */
import { BIP39_WORDS, checksumOk, readWords, type PhraseWord } from "./secrets";

/** Letters in a run before it is worth splitting (a phrase is 12+ words of 3+ letters; 15 also covers 6-word halves). */
const LONG_RUN = 15;
/** Single letters in a row (any spacing) read as one run. */
const SPACED_RUN = 10;
/** Junk letters a run may hold and still be read as list words. */
const JUNK = 2;
/**
 * List words a run must split into before it is rewritten: a phrase is 12, half of one 6. Fewer is how code reads
 * ("exactInputSingle" splits into "exact input sing" + 2 junk letters) and is left as typed.
 */
const MIN_WORDS = 6;
/** Single-character fillers a chain of list words must hold before they are dropped (view 3). */
const JUNK_CHAIN = 3;
/** Longest run views 2 and 3 read: 24 words of up to 8 letters, plus the junk (view 4 has no cap). */
const MAX_RUN = 24 * 8 + JUNK;
/** Letters a chain needs before view 4 reads it: 12 words of 3+ letters. */
const CHECKSUM_RUN = 36;
/** Phrase lengths the checksum is tried on. */
const PHRASE_SIZES = [12, 15, 18, 21, 24];
const WORD_GAIN = 4;
const JUNK_COST = 1;
/** Letters in a chain that toLlm hides whatever they spell: longer than any word, shorter than a phrase glued. */
const HIDDEN_RUN = 40;

let list: ReadonlySet<string> | null = null;
const LIST = (): ReadonlySet<string> => (list ??= new Set(BIP39_WORDS));
let indexes: ReadonlyMap<string, number> | null = null;
const INDEX = (): ReadonlyMap<string, number> => (indexes ??= new Map(BIP39_WORDS.map((w, i) => [w, i])));

/** The list as a trie over a-z: `next[node * 26 + letter]` (0: none), `word[node]` 1 when a list word ends there. */
let trie: { next: Int32Array; word: Uint8Array } | null = null;
function TRIE(): { next: Int32Array; word: Uint8Array } {
  if (trie) return trie;
  const size = BIP39_WORDS.reduce((n, w) => n + w.length, 1);
  const next = new Int32Array(size * 26);
  const word = new Uint8Array(size);
  let nodes = 1;
  for (const w of BIP39_WORDS) {
    let node = 0;
    for (let k = 0; k < w.length; k++) {
      const slot = node * 26 + w.charCodeAt(k) - 97;
      node = next[slot] ||= nodes++;
    }
    word[node] = 1;
  }
  return (trie = { next, word });
}

/** The views of `raw`, the first being `raw` itself; duplicates left out. */
export function phraseViews(raw: string): readonly string[] {
  const hit = CACHE.get(raw);
  if (hit) return hit;
  const split = splitRuns(raw);
  const views = [...new Set([raw, split, dropJunk(split), ...checksumPhrases(raw), rewrite(raw, chunkGroups(raw))])];
  CACHE.set(raw, views);
  if (CACHE.size > 4) CACHE.delete(CACHE.keys().next().value!);
  return views;
}

/** The last few messages' views: scrubSecrets, phraseExposure and likelyPhraseLevel all ask for the same message. */
const CACHE = new Map<string, readonly string[]>();

/**
 * The spans of `text` toLlm must hide (goal 261201-phrase-window): chains of HIDDEN_RUN+ letters. No word is that
 * long; a phrase glued, padded or with letters inserted can be, so it never leaves the device in the clear even
 * when no view can read it.
 */
export function hiddenRuns(text: string): { start: number; end: number }[] {
  const groups = chunkGroups(text).filter((g) => g.letters >= HIDDEN_RUN);
  if (!maybeHidden(text)) return groups;
  return [...chains(text).filter((c) => c.letters.length >= HIDDEN_RUN), ...groups];
}

/** Separators between chunks: 1-3 characters that aren't letters (spaces, commas, a newline, " - ", digits). */
const CHUNK_GAP = /^[^\p{L}]{1,3}$/u;
/** Filler between chunks ("x", "xx") a group steps over; a real word ("and", "fyi") ends it. */
const FILLER = 2;
/** Words a chunk group must hold: the partial-phrase block's own threshold (fewer is neither blocked nor held). */
const GROUP_WORDS = 8;

/**
 * Groups of chunks that together read as list words (B-19): tokens that each split exactly into BIP-39 words
 * ("legalwinner"), single list words, and 1-2 letter fillers between them, joined by 1-3 non-letters. A group counts
 * when it has GROUP_WORDS+ words, 2+ different chunks of 2+ words, and those chunks hold at least two thirds of its
 * words: ordinary text with compound words ("overview and history when Coinbase", "gateway gateway swap",
 * "sugar butter salt water lemon sunflower oil") doesn't. Each group becomes its words, spaced, in
 * view 5, so the phrase detectors read it however it was cut; one of HIDDEN_RUN+ letters is also hidden by toLlm.
 */
function chunkGroups(raw: string): ChunkGroup[] {
  const hit = GROUP_CACHE.get(raw);
  if (hit) return hit;
  const groups = findChunkGroups(raw);
  GROUP_CACHE.set(raw, groups);
  if (GROUP_CACHE.size > 4) GROUP_CACHE.delete(GROUP_CACHE.keys().next().value!);
  return groups;
}

interface ChunkGroup {
  start: number;
  end: number;
  text: string;
  letters: number;
}
/** The last few texts' groups: phraseViews and hiddenRuns (toLlm, its last scan) ask for the same text. */
const GROUP_CACHE = new Map<string, ChunkGroup[]>();

function findChunkGroups(raw: string): ChunkGroup[] {
  const words = readWords(raw);
  const kinds = words.map((w) => {
    const split = exactWords(w.text);
    return split ? { words: split } : w.text.length <= FILLER ? { words: null } : undefined;
  });
  const out: ChunkGroup[] = [];
  for (let k = 0; k < words.length; ) {
    if (!kinds[k]?.words) {
      k++;
      continue;
    }
    // extend over chunks and single fillers between two chunks
    let j = k;
    while (j + 1 < words.length && CHUNK_GAP.test(raw.slice(words[j]!.end, words[j + 1]!.start))) {
      const next = kinds[j + 1];
      if (next?.words) j++;
      else if (next && j + 2 < words.length && kinds[j + 2]?.words && CHUNK_GAP.test(raw.slice(words[j + 1]!.end, words[j + 2]!.start))) j += 2;
      else break;
    }
    const chunks = kinds.slice(k, j + 1).flatMap((c) => (c?.words ? [c.words] : []));
    const all = chunks.flat();
    const compound = chunks.filter((c) => c.length >= 2);
    const distinct = new Set(compound.map((c) => c.join(" "))).size;
    if (distinct >= 2 && all.length >= GROUP_WORDS && 3 * compound.flat().length >= 2 * all.length) {
      out.push({ start: words[k]!.start, end: words[j]!.end, text: all.join(" "), letters: all.join("").length });
    }
    k = j + 1;
  }
  return out;
}

/** `token` as BIP-39 words with nothing left over (the fewest words), or null. */
function exactWords(token: string): string[] | null {
  if (token.length < 3 || token.length > MAX_RUN) return null;
  // most words are one list word or none: only a token of two words' length (6+) needs the split
  if (LIST().has(token)) return [token];
  if (token.length < 6) return null;
  const { next, word } = TRIE();
  const n = token.length;
  const from = new Int32Array(n + 1).fill(-1);
  const count = new Int32Array(n + 1).fill(-1);
  count[0] = 0;
  for (let i = 0; i < n; i++) {
    if (count[i]! < 0) continue;
    for (let node = 0, k = i; k < n; k++) {
      node = next[node * 26 + token.charCodeAt(k) - 97]!;
      if (!node) break;
      if (word[node] && (count[k + 1]! < 0 || count[i]! + 1 < count[k + 1]!)) [count[k + 1], from[k + 1]] = [count[i]! + 1, i];
    }
  }
  if (count[n]! < 0) return null;
  const out: string[] = [];
  for (let i = n; i > 0; i = from[i]!) out.push(token.slice(from[i]!, i));
  return out.reverse();
}

/**
 * Text that may hold a hidden run: HIDDEN_RUN characters with no whitespace, `/` or `:` (a chain of words), or that
 * many single letters 1-3 characters apart. Most text has neither and skips reading its words (toLlm reads only its
 * output otherwise).
 */
function maybeHidden(text: string): boolean {
  if (LONG_CHAIN.test(text)) return true;
  // HIDDEN_RUN non-space characters, each 1-3 non-letters after the last. Read in one pass: as a regex
  // (`(?:\S[^\p{L}]{1,3}){39}\S`) it backtracks exponentially, since `\S` and a non-letter overlap.
  const chars = [...text];
  const run: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    run[i] = 0;
    if (/\s/u.test(chars[i]!)) continue;
    let best = 0;
    for (let gap = 1; gap <= 3 && i - gap - 1 >= 0; gap++) {
      if (/\p{L}/u.test(chars[i - gap]!)) break;
      best = Math.max(best, run[i - gap - 1]!);
    }
    run[i] = best + 1;
    if (run[i]! >= HIDDEN_RUN) return true;
  }
  return false;
}
const LONG_CHAIN = new RegExp(String.raw`[^\s/:]{${HIDDEN_RUN},}`, "u");

/** A hex value (an address, hash, key): its letters, digits apart, are not words. */
const HEX_VALUE = /(?<![0-9a-z])(?:0x)?[0-9a-f]{20,}(?![0-9a-z])/gi;

/**
 * Words joined by a single `.` `-` `_` `|`, or single (or spaced) letters 1-3 non-letters apart. A hex value is
 * never part of one (masked as what it is, an address or hash).
 */
function chains(raw: string): { start: number; end: number; letters: string }[] {
  const out: { start: number; end: number; letters: string }[] = [];
  const hex = [...raw.matchAll(HEX_VALUE)].map((m) => [m.index, m.index + m[0].length] as const);
  let h = 0;
  let cur: { start: number; end: number; letters: string; spaced: boolean } | null = null;
  for (const w of readWords(raw)) {
    while (h < hex.length && hex[h]![1] <= w.start) h++;
    if (h < hex.length && hex[h]![0] <= w.start) {
      if (cur) out.push({ start: cur.start, end: cur.end, letters: cur.letters });
      cur = null;
      continue;
    }
    const spaced = w.text.length === 1 || /\s/.test(raw.slice(w.start, w.end));
    const gap = cur ? raw.slice(cur.end, w.start) : "";
    if (cur && (/^[._|-]$/.test(gap) || (cur.spaced && spaced && gap.length <= 3 && !/\p{L}/u.test(gap)))) {
      cur.end = w.end;
      cur.letters += w.text;
      cur.spaced = spaced;
    } else {
      if (cur) out.push({ start: cur.start, end: cur.end, letters: cur.letters });
      cur = { start: w.start, end: w.end, letters: w.text, spaced };
    }
  }
  if (cur) out.push({ start: cur.start, end: cur.end, letters: cur.letters });
  return out;
}

/** View 4: each chain's phrase, when 12-24 words of one of its stretches pass the checksum. */
function checksumPhrases(raw: string): string[] {
  const found: string[] = [];
  for (const c of chains(raw)) {
    if (c.letters.length < CHECKSUM_RUN) continue;
    for (const words of stretches(c.letters)) {
      const phrase = checksumWindow(words);
      if (phrase) found.push(phrase.join(" "));
    }
  }
  return found.length ? [found.join("\n")] : [];
}

/**
 * The stretches of list words in `run` worth reading (maximum subarray): +WORD_GAIN a word, -JUNK_COST a junk letter,
 * and a stretch whose score drops below 0 ends, so letters before and after it cost nothing. Each stretch runs to its
 * last word (a tail that doesn't pay for the junk before it is kept: the checksum decides). Only stretches of 12+
 * words. Linear: each position tries the list words of 3-8 letters.
 */
export function stretches(run: string): string[][] {
  const n = run.length;
  const { next, word } = TRIE();
  const score = new Int32Array(n + 1).fill(-1); // below 0: unreached, or a stretch that ended
  const from = new Int32Array(n + 1).fill(-1);
  const wordLen = new Uint8Array(n + 1); // 0: reached by a junk letter
  const ends: number[] = [];
  let lastWord = -1; // where the current stretch's last word ends
  for (let i = 0; i <= n; i++) {
    if (score[i]! < 0) {
      if (lastWord >= 0) ends.push(lastWord);
      lastWord = -1;
      score[i] = 0;
      from[i] = -1;
    } else if (wordLen[i]) lastWord = i;
    const here = score[i]!;
    if (i === n) break;
    if (here - JUNK_COST > score[i + 1]!) [score[i + 1], from[i + 1], wordLen[i + 1]] = [here - JUNK_COST, i, 0];
    // the list words starting here: walk the trie until no list word goes on
    for (let node = 0, k = i; k < n; k++) {
      node = next[node * 26 + run.charCodeAt(k) - 97]!;
      if (!node) break;
      const len = k + 1 - i;
      if (word[node] && here + WORD_GAIN > score[k + 1]!) [score[k + 1], from[k + 1], wordLen[k + 1]] = [here + WORD_GAIN, i, len];
    }
  }
  if (lastWord >= 0) ends.push(lastWord);
  const out: string[][] = [];
  for (const end of ends) {
    const words: string[] = [];
    for (let i = end; from[i]! >= 0; i = from[i]!) if (wordLen[i]) words.push(run.slice(i - wordLen[i]!, i));
    if (words.length >= PHRASE_SIZES[0]!) out.push(words.reverse());
  }
  return out;
}

/**
 * The first 12-24 words in a row of `words` that pass the BIP-39 checksum, or null. A window seen before (a run of
 * one repeated word, a repeating pattern) is not checked again: windows are told apart by a 53-bit hash of their
 * list indices, so the cost stays linear.
 */
function checksumWindow(words: readonly string[]): readonly string[] | null {
  const index = words.map((w) => INDEX().get(w)!);
  const tried = new Set<number>();
  for (const size of PHRASE_SIZES) {
    for (let k = 0; k + size <= words.length; k++) {
      let a = 0x811c9dc5;
      let b = 0x9e3779b9;
      for (let j = k; j < k + size; j++) {
        a = Math.imul(a ^ index[j]!, 0x01000193);
        b = Math.imul(b ^ index[j]!, 0x85ebca6b);
      }
      const key = (a >>> 0) * 0x200000 + (b >>> 11);
      if (tried.has(key)) continue;
      tried.add(key);
      const window = words.slice(k, k + size);
      if (checksumOk(window)) return window;
    }
  }
  return null;
}

/** `raw` with every long letter run and run of single letters that splits into list words replaced by those words. */
function splitRuns(raw: string): string {
  const words = readWords(raw);
  const edits: { start: number; end: number; text: string }[] = [];
  for (let k = 0; k < words.length; ) {
    const w = words[k]!;
    if (w.text.length === 1) {
      let j = k;
      while (j + 1 < words.length && words[j + 1]!.text.length === 1 && /^[\s\p{Cf}]*$/u.test(raw.slice(words[j]!.end, words[j + 1]!.start))) j++;
      if (j - k + 1 >= SPACED_RUN) {
        const listWords = segment(words.slice(k, j + 1).map((x) => x.text).join(""));
        if (listWords) edits.push({ start: w.start, end: words[j]!.end, text: listWords.join(" ") });
      }
      k = j + 1;
      continue;
    }
    if (w.text.length >= LONG_RUN) {
      const listWords = segment(w.text);
      if (listWords) edits.push({ start: w.start, end: w.end, text: listWords.join(" ") });
    }
    k++;
  }
  return rewrite(raw, edits);
}

/**
 * `text` without single-character fillers in a chain of list words ("abandon x abandon x abandon x …"), when the
 * chain holds at least JUNK_CHAIN of them. One or two are left alone: English puts "a" and "I" between ordinary
 * words ("guess a balance, a price"), and dropping those makes our own prompts read as a phrase.
 */
function dropJunk(text: string): string {
  const words = readWords(text);
  const isList = (w: PhraseWord | undefined) => w !== undefined && LIST().has(w.text);
  const edits: { start: number; end: number; text: string }[] = [];
  let chain: PhraseWord[] = []; // the fillers of the current chain
  const close = () => {
    if (chain.length >= JUNK_CHAIN) for (const w of chain) edits.push({ start: w.start, end: w.end, text: "" });
    chain = [];
  };
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    if (isList(w)) continue;
    if (w.text.length === 1 && isList(words[k - 1]) && isList(words[k + 1])) chain.push(w);
    else close();
  }
  close();
  return rewrite(text, edits);
}

/**
 * `run` (plain a-z) as list words, with at most JUNK letters left over (dropped) between words or inside one
 * ("abandok n" is "abandon" with a "k"), or null when it can't be read that way or holds fewer than MIN_WORDS.
 * Linear: best[j][i] = most words covering run[0..i) with j junk letters; each step tries the list words of 3-8
 * letters with up to JUNK - j extra letters inside them.
 */
function segment(run: string): string[] | null {
  const n = run.length;
  if (n > MAX_RUN) return null;
  const cells = (JUNK + 1) * (n + 1);
  const at = (j: number, i: number) => j * (n + 1) + i;
  const best = new Int16Array(cells).fill(-1);
  // how each cell was reached: the previous position and junk count, and the word length (0: a junk letter)
  const fromI = new Int32Array(cells);
  const fromJ = new Int8Array(cells);
  const wordLen = new Int8Array(cells);
  const words = new Map<number, string>();
  best[at(0, 0)] = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= JUNK; j++) {
      const here = best[at(j, i)]!;
      if (here < 0) continue;
      if (j < JUNK && here > best[at(j + 1, i + 1)]!) {
        const c = at(j + 1, i + 1);
        best[c] = here;
        fromI[c] = i;
        fromJ[c] = j;
        wordLen[c] = 0;
      }
      for (let extra = 0; extra <= JUNK - j; extra++) {
        for (let len = 3; len <= 8 && i + len + extra <= n; len++) {
          const c = at(j + extra, i + len + extra);
          if (here + 1 <= best[c]!) continue;
          const word = listWordIn(run.slice(i, i + len + extra), extra);
          if (word === null) continue;
          best[c] = here + 1;
          fromI[c] = i;
          fromJ[c] = j;
          wordLen[c] = len;
          words.set(c, word);
        }
      }
    }
  }
  let j = 0;
  for (let k = 1; k <= JUNK; k++) if (best[at(k, n)]! > best[at(j, n)]!) j = k;
  if (best[at(j, n)]! < MIN_WORDS) return null;
  const out: string[] = [];
  for (let i = n; i > 0; ) {
    const c = at(j, i);
    if (wordLen[c]) out.push(words.get(c)!);
    [i, j] = [fromI[c]!, fromJ[c]!];
  }
  return out.reverse();
}

/** The list word `piece` is with `extra` letters taken out of it, or null. */
function listWordIn(piece: string, extra: number): string | null {
  if (extra === 0) return LIST().has(piece) ? piece : null;
  for (let a = 0; a < piece.length; a++) {
    const once = piece.slice(0, a) + piece.slice(a + 1);
    if (extra === 1) {
      if (LIST().has(once)) return once;
      continue;
    }
    const found = listWordIn(once, extra - 1);
    if (found !== null) return found;
  }
  return null;
}

/** `text` with each edit's span replaced by its text (edits don't overlap; any order). */
function rewrite(text: string, edits: readonly { start: number; end: number; text: string }[]): string {
  if (!edits.length) return text;
  let out = "";
  let pos = 0;
  for (const e of [...edits].sort((a, b) => a.start - b.start)) {
    out += text.slice(pos, e.start) + e.text;
    pos = e.end;
  }
  return out + text.slice(pos);
}
