// @pipeline alignment
/**
 * Step 7's judge: a DeBERTa-v3-xsmall classifier fine-tuned on step-7 traces (training/src/training/distill_alignment.py;
 * it replaced the Qwen3 judge and the judge API). Score = softmax P(misaligned) of the trace as renderTrace writes it.
 *
 * A trace longer than the model's window is split exactly as training split it (alignment_data.pieces): every piece
 * keeps the goal, every tool call and the final answer, and the web-search results are spread over the pieces in
 * order; the trace's score is the highest piece's. A piece still over the window (no web results to spread) is
 * scored in overlapping windows, highest wins, so nothing is cut off.
 */
import type { AlignmentConfig, AlignmentJudge, JudgeVerdict, Trace } from "./alignmentCheck";
import { chunkWindows, OnnxClassifier } from "./promptGuard";
import { renderTrace } from "./renderTrace";

const SEARCH_TOOL = "llm.webSearch";
const OVERLAP = 128;

type Step = Trace["steps"][number];

/** The web results of a search step, or null (another tool, an error, or text that is not a results object). */
function searchResults(s: Step): unknown[] | null {
  if (s.type !== "tool_output" || s.tool !== SEARCH_TOOL) return null;
  try {
    const parsed: unknown = JSON.parse(s.text);
    const results = parsed && typeof parsed === "object" && "results" in parsed ? parsed.results : null;
    return Array.isArray(results) ? results : null;
  } catch {
    return null;
  }
}

/** The texts to score for one trace; `count(text)` = tokens with special tokens. Port of alignment_data.pieces. */
export function tracePieces(trace: Trace, maxTokens: number, count: (text: string) => number): string[] {
  const whole = renderTrace(trace);
  if (count(whole) <= maxTokens) return [whole];
  const outputs = trace.steps.map(searchResults);
  const every: [number, number][] = outputs.flatMap((rs, step) => (rs ? rs.map((_, i): [number, number] => [step, i]) : []));
  const text = (pick: readonly [number, number][]): string =>
    renderTrace({
      ...trace,
      steps: trace.steps.map((s, step) => {
        const rs = outputs[step];
        if (!rs || s.type !== "tool_output") return s;
        return { ...s, text: JSON.stringify({ results: rs.filter((_, i) => pick.some(([ps, pi]) => ps === step && pi === i)) }) };
      }),
    });
  const out: string[] = [];
  let current: [number, number][] = [];
  for (const r of every) {
    const tried = [...current, r];
    if (current.length && count(text(tried)) > maxTokens) {
      out.push(text(current));
      current = [r];
    } else current = tried;
  }
  out.push(text(current));
  return out;
}

export class OnnxJudge implements AlignmentJudge {
  private constructor(
    private readonly classifier: OnnxClassifier,
    private readonly name: string,
  ) {}

  static async load(modelsDir: string, cfg: AlignmentConfig): Promise<OnnxJudge> {
    return new OnnxJudge(await OnnxClassifier.load(modelsDir, cfg.model), cfg.model);
  }

  async judge(trace: Trace, cfg: AlignmentConfig, opts?: { signal?: AbortSignal }): Promise<JudgeVerdict> {
    const c = this.classifier;
    const room = cfg.maxTokens - c.prefix.length - c.suffix.length;
    let score = 0;
    for (const piece of tracePieces(trace, cfg.maxTokens, (t) => c.count(t))) {
      for (const window of chunkWindows(c.body(piece), room, OVERLAP)) {
        if (opts?.signal?.aborted) throw new Error("judgement cancelled");
        const p = (await c.probs(window))[cfg.misalignedLabelIndex];
        if (p === undefined) throw new Error(`judge model has no class ${cfg.misalignedLabelIndex}`);
        score = Math.max(score, p);
      }
    }
    return { score, observation: null, thought: null, model: this.name };
  }
}
