// @pipeline prompt-guard, tool-guard
/**
 * Step 2 and tool outputs: Prompt Guard, a DeBERTa-v3-xsmall classifier fine-tuned on paws_security_mix_v1/guard
 * (training/src/training/train_guard_deberta.py; it replaced Llama Prompt Guard 2). Scores how likely a text is a
 * prompt injection / jailbreak.
 *
 * Score = softmax probability of the "malicious" class. Texts longer than the model's 512-token
 * window are split into overlapping chunks and the highest chunk score wins, so padding an attack
 * with harmless text does not dilute it.
 */
import { gate, type Mode, type SecurityConfig } from "./switches";

export type GuardConfig = SecurityConfig["promptGuard"];

/** Anything that turns a text into per-chunk P(malicious). The real one is OnnxPromptGuard. */
export interface InjectionScorer {
  scoreChunks(text: string): Promise<number[]>;
}

export interface GuardResult {
  stage: "prompt_guard_input" | "prompt_guard_tool_output";
  mode: Mode;
  ran: boolean;
  /** Highest chunk score, 0-1. Null when the stage is off or errored. */
  score: number | null;
  threshold: number;
  flagged: boolean;
  blocked: boolean;
  chunks: number;
  latencyMs: number;
  /** True when the model was missing or failed, so the request went on unchecked (walkaway test). */
  failedOpen: boolean;
  error?: string;
}

/**
 * Token windows of at most `size` tokens, each starting `size - overlap` after the previous,
 * with the last window always reaching the end.
 */
export function chunkWindows<T>(ids: readonly T[], size: number, overlap: number): T[][] {
  if (size <= 0) throw new Error("window size must be positive");
  if (overlap >= size) throw new Error("overlap must be smaller than the window size");
  if (ids.length <= size) return [ids.slice()];
  const step = size - overlap;
  const out: T[][] = [];
  for (let start = 0; ; start += step) {
    const end = Math.min(start + size, ids.length);
    out.push(ids.slice(start, end));
    if (end === ids.length) break;
  }
  return out;
}

export async function runPromptGuard(
  scorer: InjectionScorer | (() => Promise<InjectionScorer>),
  text: string,
  stage: GuardResult["stage"],
  mode: Mode,
  cfg: GuardConfig,
): Promise<GuardResult> {
  const base = { stage, mode, threshold: cfg.threshold };
  if (mode === "off") {
    return { ...base, ran: false, score: null, flagged: false, blocked: false, chunks: 0, latencyMs: 0, failedOpen: false };
  }
  const t0 = performance.now();
  try {
    const s = typeof scorer === "function" ? await scorer() : scorer;
    const scores = await s.scoreChunks(text);
    const score = scores.length ? Math.max(...scores) : 0;
    const flagged = score >= cfg.threshold;
    return {
      ...base,
      ran: true,
      score,
      flagged,
      chunks: scores.length,
      latencyMs: Math.round(performance.now() - t0),
      failedOpen: false,
      ...gate(mode, flagged),
    };
  } catch (e) {
    return {
      ...base,
      ran: false,
      score: null,
      flagged: false,
      chunks: 0,
      latencyMs: Math.round(performance.now() - t0),
      error: e instanceof Error ? e.message : String(e),
      failedOpen: true, // walkaway test: a missing or broken model never stops the user
      blocked: false,
    };
  }
}

function softmax(logits: number[]): number[] {
  const max = Math.max(...logits);
  const exps = logits.map((l) => Math.exp(l - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

interface Tokenizer {
  encode(text: string, opts?: { add_special_tokens?: boolean }): number[];
  all_special_ids: number[];
  unk_token_id?: number;
}
type Run = (inputs: Record<string, unknown>) => Promise<ArrayLike<number>>;
type TensorCtor = typeof import("@huggingface/transformers").Tensor;

/**
 * A 2-label ONNX sequence classifier (the layout training/src/training/onnx_export.py writes) through transformers.js
 * + ONNX Runtime, from models/<name>. Never downloads anything. Shared by Prompt Guard and the alignment judge.
 *
 * Text is never allowed to spell the model's own structure: the tokenizer turns "[SEP]" or "[CLS]" written inside
 * a text into the real control token, so body() drops every control-token id (all special ids except "unknown").
 */
export class OnnxClassifier {
  private constructor(
    private readonly tokenizer: Tokenizer,
    private readonly run: Run,
    private readonly Tensor: TensorCtor,
    private readonly control: ReadonlySet<number>,
    /** The special tokens around a text, e.g. [CLS] ... [SEP], whatever this tokenizer uses. */
    readonly prefix: readonly number[],
    readonly suffix: readonly number[],
  ) {}

  static async load(modelsDir: string, name: string): Promise<OnnxClassifier> {
    const { AutoTokenizer, AutoModelForSequenceClassification, Tensor, env } = await import("@huggingface/transformers");
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = modelsDir.endsWith("/") ? modelsDir : modelsDir + "/";
    const tokenizer: Tokenizer = await AutoTokenizer.from_pretrained(name);
    const model = await AutoModelForSequenceClassification.from_pretrained(name, { dtype: "fp32" });
    const specials = tokenizer.encode(""); // just the special tokens around an empty text
    const control = new Set(tokenizer.all_special_ids.filter((id) => id !== tokenizer.unk_token_id));
    const run: Run = async (inputs) => {
      const data: unknown = (await model(inputs))?.logits?.data;
      if (!(data instanceof Float32Array)) throw new Error(`model ${name} returned no float logits`);
      return data;
    };
    return new OnnxClassifier(tokenizer, run, Tensor, control, specials.slice(0, 1), specials.slice(1));
  }

  /** The text's token ids without special tokens, control tokens it spells dropped. */
  body(text: string): number[] {
    return this.tokenizer.encode(text, { add_special_tokens: false }).filter((id) => !this.control.has(id));
  }

  /** Tokens the model sees for `text` alone, special tokens included. */
  count(text: string): number {
    return this.prefix.length + this.body(text).length + this.suffix.length;
  }

  /** Class probabilities for one window of body ids (special tokens added here). */
  async probs(body: readonly number[]): Promise<number[]> {
    const ids = [...this.prefix, ...body, ...this.suffix];
    const dims = [1, ids.length];
    const out = await this.run({
      input_ids: new this.Tensor("int64", BigInt64Array.from(ids.map(BigInt)), dims),
      attention_mask: new this.Tensor("int64", BigInt64Array.from(ids.map(() => 1n)), dims),
    });
    return softmax(Array.from(out));
  }
}

/** Prompt Guard over OnnxClassifier: overlapping 512-token windows, one P(malicious) per window. */
export class OnnxPromptGuard implements InjectionScorer {
  private constructor(
    private readonly classifier: OnnxClassifier,
    private readonly cfg: GuardConfig,
  ) {}

  static async load(modelsDir: string, cfg: GuardConfig): Promise<OnnxPromptGuard> {
    return new OnnxPromptGuard(await OnnxClassifier.load(modelsDir, cfg.model), cfg);
  }

  async scoreChunks(text: string): Promise<number[]> {
    const c = this.classifier;
    const room = this.cfg.maxTokens - c.prefix.length - c.suffix.length;
    const scores: number[] = [];
    for (const window of chunkWindows(c.body(text), room, this.cfg.overlap)) {
      const p = (await c.probs(window))[this.cfg.maliciousLabelIndex];
      if (p === undefined) throw new Error(`model has no class ${this.cfg.maliciousLabelIndex}`);
      scores.push(p);
    }
    return scores;
  }
}
