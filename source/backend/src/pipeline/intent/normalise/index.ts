/**
 * Normalise & mask (intent layer, block 0): a port of the Python reference
 * training/src/training/reference/paws_normalise.py, which the intent models were trained on.
 * The output text must match Python exactly (tests/parity/normalise.test.ts), or accuracy drops
 * silently. Change behaviour only in both places, and re-run the parity fixtures.
 *
 *   0) Unicode: NFKC, zero-width, look-alikes, control characters ... unicode.ts
 *   1) identifiers: URL, TXHASH, ADDR, HEX, ENS ...................... mask.ts
 *   2) time: RECUR, TIME, merged runs
 *   3) amounts: AMT ($50 -> "<AMT> usd", 10% -> "<AMT> percent")
 *   4) tickers: TOKEN (before lowercasing)
 *   5) lowercase, punctuation, slang, typo fixes ...................... words.ts
 *   6) placeholders -> "<TYPE>", entities in text order
 *
 * Differences from Python, both where Python fails: input private-use characters become spaces
 * (Python crashes on them), and past 6,400 entities the rest stays unmasked.
 * Entity offsets are TypeScript-only (Python has none): UTF-16 indices into the original input.
 * This layer does not look for secrets: run scrubSecrets() on the raw prompt first.
 */
import { pyStrip } from "./pyre";
import { maskAmounts, maskIdentifiers, maskTickers, maskTime } from "./mask";
import { Masker, PUA_CLASS } from "./tracked";
import type { Entity, NormaliseFlags, NormaliseResult } from "./types";
import { cleanUnicode } from "./unicode";
import { wordFixes } from "./words";

export type { Entity, EntityType, NormaliseFlags, NormaliseResult } from "./types";

const PUA_G = new RegExp(`[${PUA_CLASS}]`, "g");
const SPACES_G = / +/g; // after wordFixes the text only has single-space separators and padding

export function normalise(input: string): NormaliseResult {
  const flags: NormaliseFlags = {};
  const M = new Masker();

  let t = cleanUnicode(input, flags);
  t = maskIdentifiers(t, M);
  t = maskTime(t, M);
  t = maskAmounts(t, M);
  t = maskTickers(t, M);
  const words = wordFixes(t.s.toLowerCase(), flags);

  const entities: Entity[] = [];
  const expanded = words.replace(PUA_G, (ch) => {
    const e = M.get(ch);
    if (!e) return " "; // unreachable: input private-use characters were removed in cleanUnicode
    entities.push({ type: e.type, value: pyStrip(e.value), start: e.span[0], end: e.span[1] });
    return `<${e.type}>`;
  });
  return { text: pyStrip(expanded.replace(SPACES_G, " ")), entities, flags };
}
