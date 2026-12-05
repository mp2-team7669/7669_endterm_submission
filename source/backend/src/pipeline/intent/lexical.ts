/**
 * The lexical intent model (block 3): sklearn TfidfVectorizer (char_wb 3–5-grams + word 1–2-grams)
 * + logistic regression, from lexical.json (training/src/training/export_lexical.py).
 * A 1:1 port of intent_math.LexicalModel, which export_lexical checked against sklearn itself.
 *
 * Python semantics that matter: lengths and slices count code points; \s and \w are Unicode;
 * str.lower(); str.split(). The pyre.ts helpers provide those.
 */
import { z } from "zod";
import { S, W_CLASS, pySplit } from "./normalise/pyre";

const Vectorizer = z.object({
  analyzer: z.enum(["char_wb", "word"]),
  ngram_range: z.tuple([z.number().int().positive(), z.number().int().positive()]),
  lowercase: z.boolean(),
  token_pattern: z.string().nullable(),
  sublinear_tf: z.boolean(),
  norm: z.literal("l2"),
  offset: z.number().int().nonnegative(),
  terms: z.array(z.string()),
  idf: z.array(z.number()),
});

export const LexicalFile = z.object({
  labels: z.array(z.string()).min(2),
  vectorizers: z.array(Vectorizer).min(1),
  n_features: z.number().int().positive(),
  coef_shape: z.tuple([z.number().int().positive(), z.number().int().positive()]),
  coef_b64: z.string(),
  intercept: z.array(z.number()),
});
export type LexicalFile = z.infer<typeof LexicalFile>;

/** sklearn's default token_pattern; the only one the port supports. */
export const SKLEARN_TOKEN_PATTERN = "(?u)\\b\\w\\w+\\b";
// (?u)\b\w\w+\b finds maximal runs of 2+ word characters
const TOKEN_G = new RegExp(`[${W_CLASS}]{2,}`, "gu");
const WHITE_SPACES_G = new RegExp(`${S}${S}+`, "gu"); // sklearn _white_spaces: \s\s+

/** sklearn _char_wb_ngrams on an already-lowercased document. */
export function charWbNgrams(doc: string, nMin: number, nMax: number): string[] {
  const out: string[] = [];
  for (const word of pySplit(doc.replace(WHITE_SPACES_G, " "))) {
    const w = [..." " + word + " "];
    for (let n = nMin; n <= nMax; n++) {
      let offset = 0;
      out.push(w.slice(offset, offset + n).join(""));
      while (offset + n < w.length) {
        offset++;
        out.push(w.slice(offset, offset + n).join(""));
      }
      if (offset === 0) break; // a short word counts once
    }
  }
  return out;
}

/** sklearn word analyzer: token_pattern, then n-grams joined by spaces (unigrams first). */
export function wordNgrams(doc: string, nMin: number, nMax: number): string[] {
  const tokens = doc.match(TOKEN_G) ?? [];
  if (nMax === 1) return tokens;
  const out = nMin === 1 ? [...tokens] : [];
  for (let n = Math.max(nMin, 2); n <= Math.min(nMax, tokens.length); n++) {
    for (let i = 0; i + n <= tokens.length; i++) out.push(tokens.slice(i, i + n).join(" "));
  }
  return out;
}

function decodeF32(b64: string, count: number): Float64Array {
  const bin = atob(b64);
  if (bin.length !== count * 4) throw new Error(`lexical.json: coef has ${bin.length / 4} values, expected ${count}`);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true); // little-endian, whatever the platform
  return out;
}

interface Block {
  spec: z.infer<typeof Vectorizer>;
  vocab: Map<string, number>;
  idf: Float64Array;
}

export class LexicalModel {
  readonly labels: readonly string[];
  private readonly blocks: Block[];
  private readonly coef: Float64Array; // row-major [n_labels, n_features]
  private readonly intercept: Float64Array;
  private readonly nFeatures: number;

  constructor(file: LexicalFile) {
    const [rows, cols] = file.coef_shape;
    if (rows !== file.labels.length || cols !== file.n_features || file.intercept.length !== rows) {
      throw new Error("lexical.json: coef_shape, labels, n_features and intercept disagree");
    }
    this.labels = file.labels;
    this.nFeatures = cols;
    this.blocks = file.vectorizers.map((spec) => {
      if (spec.analyzer === "word" && spec.token_pattern !== SKLEARN_TOKEN_PATTERN) {
        throw new Error(`lexical.json: unsupported token_pattern ${spec.token_pattern}`);
      }
      if (spec.terms.length !== spec.idf.length) throw new Error("lexical.json: terms and idf lengths differ");
      return { spec, vocab: new Map(spec.terms.map((t, i) => [t, i])), idf: Float64Array.from(spec.idf) };
    });
    this.coef = decodeF32(file.coef_b64, rows * cols);
    this.intercept = Float64Array.from(file.intercept);
  }

  /** Non-zero TF-IDF features of one document: global index -> value (each block L2-normalised). */
  features(text: string): Map<number, number> {
    const out = new Map<number, number>();
    for (const { spec, vocab, idf } of this.blocks) {
      const doc = spec.lowercase ? text.toLowerCase() : text;
      const [lo, hi] = spec.ngram_range;
      const grams = spec.analyzer === "char_wb" ? charWbNgrams(doc, lo, hi) : wordNgrams(doc, lo, hi);
      const counts = new Map<number, number>(); // insertion order = first occurrence, as in Python
      for (const g of grams) {
        const i = vocab.get(g);
        if (i !== undefined) counts.set(i, (counts.get(i) ?? 0) + 1);
      }
      const vals = new Map<number, number>();
      let sq = 0;
      for (const [i, c] of counts) {
        const v = (spec.sublinear_tf ? 1 + Math.log(c) : c) * idf[i]!;
        vals.set(i, v);
        sq += v * v;
      }
      const norm = Math.sqrt(sq);
      for (const [i, v] of vals) out.set(spec.offset + i, norm > 0 ? v / norm : v);
    }
    return out;
  }

  logits(text: string): Float64Array {
    const out = Float64Array.from(this.intercept);
    const f = this.features(text);
    for (let r = 0; r < out.length; r++) {
      const off = r * this.nFeatures;
      let s = 0;
      for (const [i, v] of f) s += this.coef[off + i]! * v;
      out[r]! += s;
    }
    return out;
  }
}
