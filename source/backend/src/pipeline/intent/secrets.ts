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
 *                 (cut-short phrases and one typo still count)
 *   private_key   64 hex characters without 0x; or 0x + 64 hex within 4 words after a context
 *                 word (private key, privkey, pk, secret, seed, mnemonic, import). Otherwise
 *                 0x + 64 hex is a transaction hash and is left alone.
 *   extended_key  BIP-32 xprv/xpub (and t/y/z/u/v, Y/Z/U/V variants): 111 base58 characters
 *   keystore      a JSON keystore: has both "crypto" and "ciphertext" keys
 */
import bip39 from "../../../assets/config/bip39_english.json";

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

const BIP39 = new Set<string>(bip39.words);
export const MIN_MNEMONIC_WORDS = 12;
const CONTEXT_WINDOW = 4;

interface Hit {
  start: number;
  end: number;
  kind: SecretKind;
}

// ---------- detectors (each returns raw-text spans) ----------

/**
 * 12+ words in a row with at most ONE word that isn't on the BIP-39 list: pasted phrases are
 * often cut short or have a typo, and a leaked phrase costs far more than a false alarm.
 * Words are runs of ASCII letters; numbering and punctuation between them ("1. abandon, 2. ability")
 * don't break a run. The flagged span covers the run, including the odd word when it is needed
 * to reach 12 (a typo in the first or last word).
 */
function findMnemonics(raw: string): Hit[] {
  const words = [...raw.matchAll(/[A-Za-z]+/g)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    valid: BIP39.has(m[0].toLowerCase()),
  }));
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
  const hits: Hit[] = [];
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
