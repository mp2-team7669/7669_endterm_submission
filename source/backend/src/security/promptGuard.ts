// @pipeline prompt-guard, tool-guard
/**
 * Step 2: Prompt Guard 2 (22M). Scores how likely a text is a prompt injection / jailbreak.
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

/** Prompt Guard 2 through transformers.js + ONNX Runtime. Never downloads anything. */
export class OnnxPromptGuard implements InjectionScorer {
  private constructor(
    private readonly tokenizer: {
      encode(text: string, opts?: { add_special_tokens?: boolean }): number[];
    },
    private readonly model: (inputs: Record<string, unknown>) => Promise<{ logits: { data: ArrayLike<number>; dims: number[] } }>,
    private readonly TensorCtor: new (type: string, data: BigInt64Array, dims: number[]) => unknown,
    private readonly cfg: GuardConfig,
  ) {}

  static async load(modelsDir: string, cfg: GuardConfig): Promise<OnnxPromptGuard> {
    const { AutoTokenizer, AutoModelForSequenceClassification, Tensor, env } = await import("@huggingface/transformers");
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = modelsDir.endsWith("/") ? modelsDir : modelsDir + "/";
    const tokenizer = await AutoTokenizer.from_pretrained(cfg.model);
    const model = await AutoModelForSequenceClassification.from_pretrained(cfg.model, { dtype: "fp32" });
    return new OnnxPromptGuard(
      tokenizer as never,
      ((inputs: Record<string, unknown>) => model(inputs)) as never,
      Tensor as never,
      cfg,
    );
  }

  async scoreChunks(text: string): Promise<number[]> {
    // encode("") yields just the special tokens, e.g. [CLS] [SEP], whatever this tokenizer uses
    const specials = this.tokenizer.encode("");
    const [prefix, suffix] = [specials.slice(0, 1), specials.slice(1)];
    const body = this.tokenizer.encode(text, { add_special_tokens: false });
    const room = this.cfg.maxTokens - prefix.length - suffix.length;

    const scores: number[] = [];
    for (const window of chunkWindows(body, room, this.cfg.overlap)) {
      const ids = [...prefix, ...window, ...suffix];
      const dims = [1, ids.length];
      const out = await this.model({
        input_ids: new this.TensorCtor("int64", BigInt64Array.from(ids.map(BigInt)), dims),
        attention_mask: new this.TensorCtor("int64", BigInt64Array.from(ids.map(() => 1n)), dims),
      });
      const probs = softmax(Array.from(out.logits.data));
      const p = probs[this.cfg.maliciousLabelIndex];
      if (p === undefined) throw new Error(`model has no class ${this.cfg.maliciousLabelIndex}`);
      scores.push(p);
    }
    return scores;
  }
}
