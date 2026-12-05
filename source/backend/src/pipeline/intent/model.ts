/**
 * The intent classifier for ONE normalised piece of text: encoder + heads + lexical model +
 * decision layer. Mirrors training/src/training/runtime.py, which produced the parity fixture
 * (tests/parity/intent.test.ts compares every stage).
 *
 * Load once with IntentModel.load(assets) (or getIntentModel for a cached instance); every
 * asset is validated with zod and cross-checked (same labels everywhere, matching dimensions).
 */
import { ASSET_FILES, type AssetSource } from "./assets";
import { DecisionConfig, decide, decideKept, DroppedIntents, finalProbs, oodDistance, softmax, type Decision } from "./decision";
import { OnnxEncoder, type Encoder, type EncoderOptions } from "./encoder";
import { Heads, HeadsFile } from "./heads";
import { LexicalFile, LexicalModel } from "./lexical";

export interface Classification {
  embedding: Float64Array;
  /** softmax at T = 1, before calibration (what the parity fixture records per stage) */
  leafProbs: Float64Array;
  parentProbs: Float64Array;
  lexicalProbs: Float64Array;
  /** after temperature, ensemble and joint */
  probs: Float64Array;
  distance: number;
  decision: Decision & { parent: string };
  /** classifyKept only: the dropped labels' probabilities before renormalising (audit only). */
  dropped?: Record<string, number>;
}

export class IntentModel {
  private constructor(
    private readonly encoder: Encoder,
    private readonly heads: Heads,
    private readonly lexical: LexicalModel,
    readonly config: DecisionConfig,
    /** config/dropped_intents.json */
    readonly dropped: readonly string[] = [],
  ) {}

  get labels(): readonly string[] {
    return this.heads.labels;
  }

  get modelVersion(): string {
    return this.config.model_version;
  }

  /** Load from assets; `encoder` lets tests inject a fake instead of the ONNX model. */
  static async load(assets: AssetSource, opts: EncoderOptions & { encoder?: Encoder } = {}): Promise<IntentModel> {
    const [heads, lexical, config, dropped, encoder] = await Promise.all([
      assets.json(ASSET_FILES.heads).then((j) => new Heads(HeadsFile.parse(j))),
      assets.json(ASSET_FILES.lexical).then((j) => new LexicalModel(LexicalFile.parse(j))),
      assets.json(ASSET_FILES.decision).then((j) => DecisionConfig.parse(j)),
      assets.json(ASSET_FILES.dropped).then((j) => DroppedIntents.parse(j).dropped_intents),
      opts.encoder ? Promise.resolve(opts.encoder) : OnnxEncoder.load(assets, opts),
    ]);
    const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
    if (!same(heads.labels, lexical.labels) || !same(heads.labels, config.labels)) {
      throw new Error("intent assets disagree on the label order (heads / lexical / decision_config): re-export them together");
    }
    if (encoder.dim !== heads.dim) throw new Error(`encoder gives ${encoder.dim} dims, heads expect ${heads.dim}`);
    if (config.ood.centroids.length !== heads.labels.length || config.ood.centroids.some((c) => c.length !== heads.dim)) {
      throw new Error("decision_config.json centroids do not match the labels × embedding size");
    }
    for (const l of [...config.safety.intents, "out_of_scope", "unsupported_action"]) {
      if (!heads.labels.includes(l)) throw new Error(`decision_config.json refers to unknown intent ${l}`);
    }
    if (encoder instanceof OnnxEncoder) await encoder.warmUp();
    for (const l of dropped) if (!heads.labels.includes(l)) throw new Error(`dropped_intents.json names unknown intent ${l}`);
    return new IntentModel(encoder, heads, lexical, config, dropped);
  }

  async classify(normalisedText: string): Promise<Classification> {
    const embedding = await this.encoder.embed(normalisedText);
    const { leaf, parent } = this.heads.logits(embedding);
    const lexicalLogits = this.lexical.logits(normalisedText);
    const probs = finalProbs(leaf, parent, lexicalLogits, this.config, this.heads.leafParentIndex);
    const distance = oodDistance(embedding, this.config.ood.centroids);
    const decision = decide(probs, distance, this.heads.labels, this.config);
    return {
      embedding,
      leafProbs: softmax(leaf),
      parentProbs: softmax(parent),
      lexicalProbs: softmax(lexicalLogits),
      probs,
      distance,
      decision: { ...decision, parent: this.heads.leafToParent[decision.intent]! },
    };
  }

  /** classify() as the app uses it: with config/dropped_intents.json applied. The parity test checks classify() itself. */
  async classifyKept(normalisedText: string): Promise<Classification> {
    const c = await this.classify(normalisedText);
    if (!this.dropped.length) return c;
    const { probs, dropped, decision } = decideKept(c.probs, c.distance, this.heads.labels, this.config, this.dropped);
    return { ...c, probs, decision: { ...decision, parent: this.heads.leafToParent[decision.intent]! }, dropped };
  }

  /** For tests: the lexical model's raw features. */
  lexicalFeatures(normalisedText: string): Map<number, number> {
    return this.lexical.features(normalisedText);
  }
}

const cache = new WeakMap<AssetSource, Promise<IntentModel>>();

/** Load once per asset source and reuse; a failed load is not cached, so it can be retried. */
export function getIntentModel(assets: AssetSource, opts: EncoderOptions = {}): Promise<IntentModel> {
  let p = cache.get(assets);
  if (!p) {
    p = IntentModel.load(assets, opts);
    cache.set(assets, p);
    p.catch(() => cache.delete(assets));
  }
  return p;
}
