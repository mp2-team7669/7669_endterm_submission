/**
 * The normaliser's word lists, from backend/assets/config/rules.json.
 *
 * That file is generated from the Python reference
 * (training/src/training/export_normalise_rules.py), so both sides use the same lists.
 * Imported statically: normalise() stays synchronous and works the same in Node and the worker.
 */
import { z } from "zod";
import rulesJson from "../../../../assets/config/rules.json";

export const PLACEHOLDER_TYPES = ["URL", "TXHASH", "ADDR", "HEX", "ENS", "RECUR", "TIME", "AMT", "TOKEN"] as const;
export type EntityType = (typeof PLACEHOLDER_TYPES)[number];

const RulesFile = z.object({
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  placeholderTypes: z.array(z.string()),
  slang: z.record(z.string(), z.string()),
  safeTickers: z.array(z.string()),
  ambiguousTickers: z.array(z.string()),
  tickerAliases: z.array(z.string()),
  domainVocab: z.array(z.string()),
  protectedWords: z.array(z.string()),
  fuzzy: z.strictObject({
    enabled: z.boolean(),
    minLen: z.number().int().positive(),
    shortMaxLen: z.number().int().positive(),
    shortMaxDist: z.number().int().nonnegative(),
    longMaxDist: z.number().int().nonnegative(),
  }),
  inflections: z.array(z.string()),
  zeroWidth: z.array(z.string().length(1)),
  confusables: z.record(z.string().length(1), z.string().length(1)),
  fiatWords: z.record(z.string(), z.string()),
});

const raw = RulesFile.parse(rulesJson);

if (raw.placeholderTypes.join() !== PLACEHOLDER_TYPES.join()) {
  throw new Error("rules.json placeholderTypes do not match the normaliser's entity types");
}

export const RULES = {
  sourceSha256: raw.sourceSha256,
  // Maps and Sets, not plain-object lookups: a word like "constructor" must not hit Object.prototype.
  slang: new Map(Object.entries(raw.slang)),
  safeTickers: new Set(raw.safeTickers),
  ambiguousTickers: new Set(raw.ambiguousTickers),
  /** Longest first, so "wrapped ether" wins over "ether" (as in Python). */
  tickerAliases: [...raw.tickerAliases].sort((a, b) => b.length - a.length),
  /** Sorted by code point, as Python's sorted(); the fuzzy tie-break depends on this order. */
  domainVocab: raw.domainVocab,
  domainVocabSet: new Set(raw.domainVocab),
  protectedWords: new Set(raw.protectedWords),
  fuzzy: raw.fuzzy,
  inflections: new Set(raw.inflections),
  zeroWidth: new Set(raw.zeroWidth),
  confusables: new Map(Object.entries(raw.confusables)),
  fiatWords: new Map(Object.entries(raw.fiatWords)),
};

/** Python: fuzzy_max_dist(word_len). */
export function fuzzyMaxDist(wordLen: number): number {
  return wordLen <= RULES.fuzzy.shortMaxLen ? RULES.fuzzy.shortMaxDist : RULES.fuzzy.longMaxDist;
}
