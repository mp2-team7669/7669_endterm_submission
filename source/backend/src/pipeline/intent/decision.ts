/**
 * Decision layer (intent block 4). A 1:1 port of training/src/training/intent_math.py:
 *
 *   1. temperature        softmax(logits / T)
 *   2. ensemble           w·encoder + (1−w)·lexical
 *   3. joint              leaf × parent(leaf)^α, renormalised
 *   4. safety             any safety intent ≥ threshold            -> sensitive
 *   5. out of distribution / out_of_scope                          -> unknown
 *   6. unsupported_action                                          -> unsupported
 *   7. small margin or low confidence                              -> ambiguous (+ top alternatives)
 *   8. otherwise                                                   -> ok
 *
 * Every number comes from decision_config.json (training/src/training/calibrate.py).
 * Status precedence follows from the order: sensitive > unknown > unsupported > ambiguous > ok.
 */
import { z } from "zod";

export const OUT_OF_SCOPE = "out_of_scope";
export const UNSUPPORTED = "unsupported_action";

export const DecisionConfig = z.object({
  model_version: z.string(),
  labels: z.array(z.string()).min(2),
  temperature: z.object({ encoder: z.number().positive(), lexical: z.number().positive() }),
  ensemble_w: z.number().min(0).max(1),
  alpha: z.number().min(0),
  safety: z.object({ intents: z.array(z.string()), threshold: z.number().min(0).max(1) }),
  ood: z.object({
    max_distance: z.number(),
    out_of_scope_threshold: z.number().min(0).max(1),
    centroids: z.array(z.array(z.number())),
  }),
  ambiguity: z.object({
    min_margin: z.number().min(0),
    min_confidence: z.number().min(0),
    alternatives: z.number().int().positive(),
  }),
});
export type DecisionConfig = z.infer<typeof DecisionConfig>;

export type ModelStatus = "ok" | "ambiguous" | "unsupported" | "unknown" | "sensitive";

export const DroppedIntents = z.object({ _comment: z.string().optional(), dropped_intents: z.array(z.string()) });

/**
 * PLACEHOLDER(harmful-dropped). Labels the trained heads still have but the app no longer predicts (config/dropped_intents.json, until the next
 * retraining). Their probability is removed and the rest renormalised, so the top intent, margin, alternatives and
 * status are worked out without them. Returns the removed probabilities, for the audit only.
 */
export function dropLabels(probs: ArrayLike<number>, labels: readonly string[], dropped: readonly string[]): { probs: Float64Array; dropped: Record<string, number> } {
  const out = Float64Array.from(probs);
  const removed: Record<string, number> = {};
  let kept = 0;
  labels.forEach((l, i) => {
    if (dropped.includes(l)) {
      removed[l] = out[i]!;
      out[i] = 0;
    } else kept += out[i]!;
  });
  if (kept > 0) for (let i = 0; i < out.length; i++) out[i] = out[i]! / kept;
  return { probs: out, dropped: removed };
}

/**
 * dropLabels for the app's ranking. A dropped label never hands its place to a safety intent: when the original top
 * was dropped and a safety intent would take over, the safety intents leave the ranking too. They are still judged by
 * their threshold on the original probabilities (decide()'s `safety`), so a real one still makes the task sensitive.
 */
export function keptRanking(probs: ArrayLike<number>, labels: readonly string[], cfg: DecisionConfig, dropped: readonly string[]): { probs: Float64Array; dropped: Record<string, number> } {
  const kept = dropLabels(probs, labels, dropped);
  const top = (p: ArrayLike<number>) => labels[Array.prototype.indexOf.call(p, Math.max(...Array.from(p)))]!;
  if (!dropped.includes(top(probs)) || !cfg.safety.intents.includes(top(kept.probs))) return kept;
  return { probs: dropLabels(probs, labels, [...dropped, ...cfg.safety.intents]).probs, dropped: kept.dropped };
}

/** decide() as the app runs it: ranked without the dropped labels (keptRanking), safety judged on the original `probs`. */
export function decideKept(probs: ArrayLike<number>, distance: number, labels: readonly string[], cfg: DecisionConfig, dropped: readonly string[]) {
  const kept = keptRanking(probs, labels, cfg, dropped);
  return { ...kept, decision: decide(kept.probs, distance, labels, cfg, { probs, ignore: dropped }) };
}

export interface Decision {
  intent: string;
  confidence: number;
  status: ModelStatus;
  flags: string[];
  alternatives: { intent: string; confidence: number }[];
}

export function softmax(z: ArrayLike<number>, temperature = 1): Float64Array {
  let max = -Infinity;
  for (let i = 0; i < z.length; i++) max = Math.max(max, z[i]! / temperature);
  const out = new Float64Array(z.length);
  let sum = 0;
  for (let i = 0; i < z.length; i++) {
    out[i] = Math.exp(z[i]! / temperature - max);
    sum += out[i]!;
  }
  for (let i = 0; i < out.length; i++) out[i]! /= sum;
  return out;
}

/** Steps 1–3: temperature, ensemble, joint. `lexicalLogits` may be null when w = 1. */
export function finalProbs(
  leafLogits: ArrayLike<number>,
  parentLogits: ArrayLike<number>,
  lexicalLogits: ArrayLike<number> | null,
  cfg: DecisionConfig,
  leafParentIndex: readonly number[],
): Float64Array {
  const enc = softmax(leafLogits, cfg.temperature.encoder);
  const parent = softmax(parentLogits, cfg.temperature.encoder);
  const w = cfg.ensemble_w;
  let mix = enc;
  if (lexicalLogits !== null && w < 1) {
    const lex = softmax(lexicalLogits, cfg.temperature.lexical);
    mix = enc.map((e, i) => w * e + (1 - w) * lex[i]!);
  }
  const s = mix.map((p, i) => p * parent[leafParentIndex[i]!]! ** cfg.alpha);
  const sum = s.reduce((a, b) => a + b, 0);
  return s.map((x) => x / sum);
}

/** 1 − cosine similarity to the nearest class centroid (all-zero rows are classes with no data). */
export function oodDistance(embedding: ArrayLike<number>, centroids: readonly (readonly number[])[]): number {
  let best = -Infinity;
  for (const c of centroids) {
    let dot = 0;
    let norm = 0;
    for (let i = 0; i < c.length; i++) {
      dot += embedding[i]! * c[i]!;
      norm += c[i]! * c[i]!;
    }
    if (norm > 0) best = Math.max(best, dot);
  }
  return 1 - best;
}

/**
 * Steps 4–8 for one prompt, from its final probabilities and distance. After dropLabels, `safety` gives the
 * probabilities before renormalising and the dropped labels: the threshold judges the kept safety intents on their
 * original values, so dropping a label never pushes another one over it.
 */
export function decide(
  probs: ArrayLike<number>,
  distance: number,
  labels: readonly string[],
  cfg: DecisionConfig,
  safety: { probs: ArrayLike<number>; ignore: readonly string[] } = { probs, ignore: [] },
): Decision {
  // descending, ties keep the lower index (numpy argsort(-p, kind="stable"))
  const order = Array.from({ length: probs.length }, (_, i) => i).sort((a, b) => probs[b]! - probs[a]! || a - b);
  const top = order[0]!;
  const intent = labels[top]!;
  const confidence = probs[top]!;
  const margin = order.length > 1 ? confidence - probs[order[1]!]! : confidence;
  const idx = new Map(labels.map((l, i) => [l, i]));
  const p = (label: string) => probs[idx.get(label)!]!;

  const sensitive = cfg.safety.intents.filter((l) => !safety.ignore.includes(l) && safety.probs[idx.get(l)!]! >= cfg.safety.threshold);
  if (sensitive.length) return { intent, confidence, status: "sensitive", flags: sensitive.map((l) => `safety:${l}`), alternatives: [] };

  const flags: string[] = [];
  if (distance > cfg.ood.max_distance) flags.push("out_of_distribution");
  if (intent === OUT_OF_SCOPE || p(OUT_OF_SCOPE) >= cfg.ood.out_of_scope_threshold) flags.push("out_of_scope");
  if (flags.length) return { intent, confidence, status: "unknown", flags, alternatives: [] };

  if (intent === UNSUPPORTED) return { intent, confidence, status: "unsupported", flags: [], alternatives: [] };

  const amb = cfg.ambiguity;
  if (margin < amb.min_margin || confidence < amb.min_confidence) {
    return {
      intent,
      confidence,
      status: "ambiguous",
      flags: [margin < amb.min_margin ? "low_margin" : "low_confidence"],
      alternatives: order.slice(0, amb.alternatives).map((i) => ({ intent: labels[i]!, confidence: probs[i]! })),
    };
  }
  return { intent, confidence, status: "ok", flags: [], alternatives: [] };
}
