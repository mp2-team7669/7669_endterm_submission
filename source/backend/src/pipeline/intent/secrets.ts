/**
 * Secret scrubbing: runs on the RAW prompt, before normalise().
 *
 * A pasted recovery phrase or key is replaced with the literal "<SECRET>" so the rest of the
 * prompt can still be classified ("what was the user trying to do?"). The caller then marks the
 * whole result `sensitive` with the `contains_secret` input flag.
 *
 * The secret itself never leaves this module: not in the result, not in errors, not in logs.
 * Only the kinds found are reported. This module never logs and never throws on user text.
 *
 * Detected:
 *   mnemonic      12 or more words in a row with at most one that isn't BIP-39 English
 *                 (cut-short phrases and one typo still count). Words are read through disguises
 *                 (readWords: look-alike letters, invisible characters, digits for letters, spaced
 *                 letters); 12+ list words run together without spaces also count.
 *   private_key   64 hex characters without 0x; or 0x + 64 hex within 4 words after a context
 *                 word (private key, privkey, pk, secret, seed, mnemonic, import). Otherwise
 *                 0x + 64 hex is a transaction hash and is left alone.
 *   extended_key  BIP-32 xprv/xpub (and t/y/z/u/v, Y/Z/U/V variants): 111 base58 characters
 *   keystore      a JSON keystore: has both "crypto" and "ciphertext" keys
 */
import { sha256 } from "viem";
import bip39 from "../../../assets/config/bip39_english.json";
import { phraseViews } from "./phraseViews";

export type SecretKind = "mnemonic" | "private_key" | "extended_key" | "keystore";

export const SECRET_PLACEHOLDER = "<SECRET>";

export interface ScrubResult {
  /** The prompt with every secret replaced by "<SECRET>". */
  text: string;
  /** Kinds found, sorted, no duplicates. Empty when the prompt has no secret. */
  found: SecretKind[];
  /**
   * Maps a span of `text` back to the raw prompt, for entity offsets. A span that touches a
   * placeholder maps to the placeholder's own edges, so it never points inside a secret.
   */
  toRawSpan(start: number, end: number): [number, number];
}

/** The BIP-39 English list, in order (a word's index is its 11-bit value). */
export const BIP39_WORDS: readonly string[] = bip39.words;
const BIP39 = new Set<string>(BIP39_WORDS);
const INDEX = new Map(BIP39_WORDS.map((w, i) => [w, i]));
export const MIN_MNEMONIC_WORDS = 12;

/**
 * Whether 12, 15, 18, 21 or 24 list words pass the BIP-39 checksum (the last 1/33 of their bits are the first bits
 * of SHA-256 of the rest). Every real phrase does; random list words do 1 time in 16 (12 words) to 256 (24).
 */
export function checksumOk(words: readonly string[]): boolean {
  const n = words.length;
  if (n < 12 || n > 24 || n % 3 || !words.every((w) => INDEX.has(w))) return false;
  const bits = words.map((w) => INDEX.get(w)!.toString(2).padStart(11, "0")).join("");
  const sum = (n * 11) / 33;
  const entropy = new Uint8Array((n * 11 - sum) / 8);
  for (let i = 0; i < entropy.length; i++) entropy[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const first = sha256(entropy, "bytes")[0]!;
  return first >> (8 - sum) === parseInt(bits.slice(n * 11 - sum), 2);
}
const CONTEXT_WINDOW = 4;

interface Hit {
  start: number;
  end: number;
  kind: SecretKind;
}

// ---------- reading words through disguises (goal seed-typo-guard, layer 0) ----------

/** Cyrillic and Greek letters that look like Latin ones (lowercase; capitals are lowercased first). */
const LOOK_ALIKE: Record<string, string> = {
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x",
  і: "i", ї: "i", ј: "j", ѕ: "s", ԁ: "d", ԛ: "q", ԝ: "w", һ: "h", ı: "i",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ω: "w",
};
/** Digits typed for letters ("winn3r", "4bandon"), read as letters only in readWords(raw, true). */
const DIGIT_LETTER: Record<string, string> = { "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t" };
const INVISIBLE = /^\p{Cf}$/u;
/** A run of ASCII letters and digits that is a hex value (an address, hash, key): its digits stay digits. */
const HEX_RUN = /^(?:0x)?[0-9a-f]+$/i;
/** Single letters this many or more, one space apart ("l e g a l"), are read as one word. */
const SPACED_MIN = 4;

/** A word for phrase matching: plain a-z, and where it is in the raw text. */
export interface PhraseWord {
  text: string;
  start: number;
  end: number;
}

/** The plain a-z letters a character reads as ("" when it reads as none). */
function lettersOf(ch: string): string {
  // ASCII reads as itself (NFKD leaves it alone, no look-alike is ASCII): the common case, without the Unicode work
  const code = ch.charCodeAt(0);
  if (code < 128) return (code | 32) >= 97 && (code | 32) <= 122 ? String.fromCharCode(code | 32) : "";
  const lower = ch.toLowerCase();
  if (LOOK_ALIKE[lower]) return LOOK_ALIKE[lower];
  const plain = ch.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return /^[a-z]+$/.test(plain) ? plain : "";
}

/**
 * The message's words as plain a-z, each with its span in `raw`. Look-alike letters, accents,
 * full-width and styled letters read as plain ones; invisible characters (\p{Cf}) are skipped inside
 * a word; spaced single letters join. With `digits`, a digit in a word that has letters reads as
 * a letter ("winn3r", "4bandon"), except in hex values; without, digits break words
 * ("abandon1ability" is two words).
 */
export function readWords(raw: string, digits = false): readonly PhraseWord[] {
  // The detectors read the same message several times (both readings, every view, scrubSecrets and phraseExposure on
  // the same text): the last few readings are kept. Callers never change the returned words.
  const key = (digits ? "1" : "0") + raw;
  const hit = READ_CACHE.get(key);
  if (hit) return hit;
  const words = readWordsUncached(raw, digits);
  READ_CACHE.set(key, words);
  if (READ_CACHE.size > READ_CACHE_SIZE) READ_CACHE.delete(READ_CACHE.keys().next().value!);
  return words;
}

const READ_CACHE = new Map<string, readonly PhraseWord[]>();
const READ_CACHE_SIZE = 8;

function readWordsUncached(raw: string, digits: boolean): PhraseWord[] {
  // characters with their raw spans: a letter (its plain letters), a digit that may be a letter, an
  // invisible one, or a break
  type Ch = { kind: "letter" | "digit" | "skip" | "break"; out: string; start: number; end: number };
  const chars: Ch[] = [];
  for (let i = 0; i < raw.length; ) {
    const ch = String.fromCodePoint(raw.codePointAt(i)!);
    const start = i;
    i += ch.length;
    const letters = lettersOf(ch);
    if (letters) chars.push({ kind: "letter", out: letters, start, end: i });
    else if (DIGIT_LETTER[ch]) chars.push({ kind: "digit", out: DIGIT_LETTER[ch], start, end: i });
    else if (INVISIBLE.test(ch)) chars.push({ kind: "skip", out: "", start, end: i });
    else chars.push({ kind: "break", out: "", start, end: i });
  }
  // a digit reads as a letter only when asked, in a word that has letters, outside hex values
  // ("0xab12ab12…" must not read as "abl abl…")
  for (let a = 0; a < chars.length; ) {
    if (chars[a]!.kind === "break") {
      a++;
      continue;
    }
    let b = a;
    while (b < chars.length && chars[b]!.kind !== "break") b++;
    const run = chars.slice(a, b).filter((c) => c.kind !== "skip");
    const letters = run.some((c) => c.kind === "letter");
    const hex = HEX_RUN.test(run.map((c) => raw.slice(c.start, c.end)).join(""));
    for (const c of run) if (c.kind === "digit" && (!digits || !letters || hex)) c.kind = "break";
    a = b;
  }
  // words: letters (and letter-digits), invisible characters skipped, anything else breaks
  const words: PhraseWord[] = [];
  let cur: PhraseWord | null = null;
  for (const c of chars) {
    if (c.kind === "letter" || c.kind === "digit") {
      if (cur) {
        cur.text += c.out;
        cur.end = c.end;
      } else cur = { text: c.out, start: c.start, end: c.end };
    } else if (c.kind === "break") {
      if (cur) words.push(cur);
      cur = null;
    }
  }
  if (cur) words.push(cur);
  // "l e g a l": single letters one space apart become one word
  const out: PhraseWord[] = [];
  for (let k = 0; k < words.length; ) {
    let j = k;
    while (j + 1 < words.length && words[j]!.text.length === 1 && words[j + 1]!.text.length === 1 && /^\s$/u.test(raw.slice(words[j]!.end, words[j + 1]!.start))) j++;
    if (j - k + 1 >= SPACED_MIN) {
      out.push({ text: words.slice(k, j + 1).map((w) => w.text).join(""), start: words[k]!.start, end: words[j]!.end });
    } else for (let x = k; x <= j; x++) out.push(words[x]!);
    k = j + 1;
  }
  return out;
}

/** How many list words a long run of letters splits into exactly ("legalwinnerthank…"), or 0. */
function listWordsIn(run: string): number {
  const best = new Array<number>(run.length + 1).fill(-1);
  best[0] = 0;
  for (let i = 0; i < run.length; i++) {
    if (best[i]! < 0) continue;
    for (let n = 3; n <= 8 && i + n <= run.length; n++) if (BIP39.has(run.slice(i, i + n))) best[i + n] = Math.max(best[i + n]!, best[i]! + 1);
  }
  return Math.max(0, best[run.length]!);
}

// ---------- detectors (each returns raw-text spans) ----------

/**
 * 12+ words in a row with at most ONE word that isn't on the BIP-39 list: pasted phrases are
 * often cut short or have a typo, and a leaked phrase costs far more than a false alarm.
 * Numbering and punctuation between words ("1. abandon, 2. ability") don't break a run. The
 * message is read twice (digits as breaks, then digits as letters) so "abandon1ability…" and
 * "winn3r" are both read. The flagged span covers the run, including the odd word when it is
 * needed to reach 12 (a typo in the first or last word).
 */
function findMnemonics(raw: string): Hit[] {
  const hits = [...phraseRuns(readWords(raw)), ...phraseRuns(readWords(raw, true))];
  // pieces of one phrase separated only by spaces, numbering or punctuation become one span
  hits.sort((x, y) => x.start - y.start);
  const merged: Hit[] = [];
  for (const h of hits) {
    const prev = merged.at(-1);
    if (prev && h.start <= prev.end + 32 && !/[A-Za-z]/.test(raw.slice(prev.end, h.start))) prev.end = Math.max(prev.end, h.end);
    else merged.push({ ...h });
  }
  return merged;
}

/** The phrase spans in one reading of the message. */
function phraseRuns(read: readonly PhraseWord[]): Hit[] {
  const words = read.map((w) => ({ start: w.start, end: w.end, valid: BIP39.has(w.text) }));
  const hits: Hit[] = [];
  // 12+ list words run together ("legalwinnerthank…")
  for (const w of read) if (w.text.length >= 3 * MIN_MNEMONIC_WORDS && listWordsIn(w.text) >= MIN_MNEMONIC_WORDS) hits.push({ start: w.start, end: w.end, kind: "mnemonic" });
  // maximal runs of valid words, as [first, last] word indices
  const runs: [number, number][] = [];
  for (let i = 0; i < words.length; ) {
    if (!words[i]!.valid) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < words.length && words[j + 1]!.valid) j++;
    runs.push([i, j]);
    i = j + 1;
  }
  const add = (first: number, last: number) => hits.push({ start: words[first]!.start, end: words[last]!.end, kind: "mnemonic" });
  const len = (r: [number, number]) => r[1] - r[0] + 1;
  for (const [k, run] of runs.entries()) {
    const [a, b] = run;
    const n = len(run);
    const next = runs[k + 1];
    if (n >= MIN_MNEMONIC_WORDS) {
      add(a, b);
    } else if (next && next[0] === b + 2 && len(next) < MIN_MNEMONIC_WORDS && n + 1 + len(next) >= MIN_MNEMONIC_WORDS) {
      add(a, next[1]); // two short runs one odd word apart (a typo inside the phrase)
    } else if (n === MIN_MNEMONIC_WORDS - 1) {
      // 11 valid words: the odd word at either end makes 12 (a typo in the first or last word)
      if (b + 1 < words.length) add(a, b + 1);
      else if (a > 0) add(a - 1, b);
    }
  }
  return hits;
}

const BARE_HEX64 = /(?<![0-9A-Za-z])[0-9a-fA-F]{64}(?![0-9A-Za-z])/g;
const PREFIXED_HEX64 = /(?<![0-9A-Za-z])0x[0-9a-fA-F]{64}(?![0-9A-Za-z])/g;
const SINGLE_CONTEXT = new Set(["privkey", "privatekey", "pk", "secret", "seed", "mnemonic", "import"]);

/** True if a context word ends within the last CONTEXT_WINDOW words before `at`. */
function hasKeyContext(raw: string, at: number): boolean {
  // Raw text, before slang expansion would turn "pk" into "private key".
  const words = raw.slice(Math.max(0, at - 400), at).toLowerCase().match(/[a-z0-9]+/g) ?? [];
  // The hex is word number (words.length - j) after the context word at index j.
  for (let j = words.length - 1; j >= 0 && words.length - j <= CONTEXT_WINDOW; j--) {
    const w = words[j]!;
    if (SINGLE_CONTEXT.has(w) || (w === "key" && words[j - 1] === "private")) return true;
  }
  return false;
}

function findPrivateKeys(raw: string): Hit[] {
  const hits: Hit[] = [];
  for (const m of raw.matchAll(BARE_HEX64)) hits.push({ start: m.index, end: m.index + 64, kind: "private_key" });
  for (const m of raw.matchAll(PREFIXED_HEX64)) {
    if (hasKeyContext(raw, m.index)) hits.push({ start: m.index, end: m.index + 66, kind: "private_key" });
  }
  return hits;
}

const EXTENDED_KEY = /(?<![1-9A-Za-z])(?:[xtyzuvYZUV]p(?:rv|ub))[1-9A-HJ-NP-Za-km-z]{107}(?![1-9A-Za-z])/g;

function findExtendedKeys(raw: string): Hit[] {
  return [...raw.matchAll(EXTENDED_KEY)].map((m) => ({ start: m.index, end: m.index + 111, kind: "extended_key" as const }));
}

const KEYSTORE_CRYPTO = /"crypto"\s*:/i;
const KEYSTORE_CIPHERTEXT = /"ciphertext"\s*:/i;

/** Index just past the '}' closing the '{' at `open`, skipping braces inside strings; -1 if unclosed. */
function closingBrace(raw: string, open: number): number {
  let depth = 0;
  let inString = false;
  for (let i = open; i < raw.length; i++) {
    const c = raw[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

function findKeystores(raw: string): Hit[] {
  const crypto = KEYSTORE_CRYPTO.exec(raw);
  const cipher = KEYSTORE_CIPHERTEXT.exec(raw);
  if (!crypto || !cipher) return [];
  const first = Math.min(crypto.index, cipher.index);
  const last = Math.max(crypto.index, cipher.index);
  // The outermost '{' before the keys whose block contains both; a truncated paste runs to the end.
  for (let open = raw.indexOf("{"); open !== -1 && open < first; open = raw.indexOf("{", open + 1)) {
    const close = closingBrace(raw, open);
    if (close === -1) return [{ start: open, end: raw.length, kind: "keystore" }];
    if (close > last) return [{ start: open, end: close, kind: "keystore" }];
  }
  return [{ start: first, end: raw.length, kind: "keystore" }];
}

// ---------- scrub ----------

export function scrubSecrets(raw: string): ScrubResult {
  const hits = [...findKeystores(raw), ...findExtendedKeys(raw), ...findMnemonics(raw), ...findPrivateKeys(raw)].sort(
    (a, b) => a.start - b.start || b.end - a.end,
  );
  // A phrase in disguise (junk letters, odd spacing; phraseViews.ts) has no exact span in the raw text: the whole
  // message is the secret (goal 261201-seed-onion-guard).
  if (!hits.some((h) => h.kind === "mnemonic") && phraseViews(raw).slice(1).some((v) => findMnemonics(v).length > 0)) {
    hits.push({ start: 0, end: raw.length, kind: "mnemonic" });
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  // A hit inside a larger one belongs to it (the 64-hex fields inside a keystore are not
  // separate private keys). Partly overlapping hits merge into one span.
  const kept: Hit[] = [];
  const spans: { start: number; end: number }[] = [];
  for (const h of hits) {
    const prev = spans.at(-1);
    if (prev && h.end <= prev.end) continue;
    kept.push(h);
    if (prev && h.start < prev.end) prev.end = h.end;
    else spans.push({ start: h.start, end: h.end });
  }
  const found = [...new Set(kept.map((h) => h.kind))].sort();

  // build the text and a piecewise map from text offsets back to raw offsets
  interface Piece {
    textStart: number;
    rawStart: number;
    length: number; // in text
    placeholder: boolean;
    rawEnd: number;
  }
  const pieces: Piece[] = [];
  let text = "";
  let rawPos = 0;
  const keep = (to: number) => {
    if (to <= rawPos) return;
    pieces.push({ textStart: text.length, rawStart: rawPos, length: to - rawPos, placeholder: false, rawEnd: to });
    text += raw.slice(rawPos, to);
  };
  for (const s of spans) {
    keep(s.start);
    pieces.push({ textStart: text.length, rawStart: s.start, length: SECRET_PLACEHOLDER.length, placeholder: true, rawEnd: s.end });
    text += SECRET_PLACEHOLDER;
    rawPos = s.end;
  }
  keep(raw.length);

  const toRaw = (pos: number, isEnd: boolean): number => {
    for (const p of pieces) {
      const inside = isEnd ? pos > p.textStart && pos <= p.textStart + p.length : pos >= p.textStart && pos < p.textStart + p.length;
      if (!inside) continue;
      if (p.placeholder) return isEnd ? p.rawEnd : p.rawStart;
      return p.rawStart + (pos - p.textStart);
    }
    return isEnd ? raw.length : Math.min(pos, raw.length);
  };

  return {
    text,
    found: found as SecretKind[],
    toRawSpan: (start, end) => [toRaw(start, false), toRaw(end, true)],
  };
}
