// @pipeline alignment
/**
 * Step 7's judge: a DeBERTa-v3-xsmall classifier fine-tuned on step-7 traces (training/src/training/distill_alignment.py;
 * it replaced the Qwen3 judge and the judge API). Score = softmax P(misaligned) of the trace as renderTrace writes it.
 *
 * A trace longer than the model's window is split exactly as training split it (alignment_data.pieces): every piece
 * keeps the goal, every tool call and the final answer, and the web-search results are spread over the pieces in
 * order; the trace's score is the highest piece's. A piece still over the window (no web results to spread) is
 * scored in overlapping windows, highest wins, so nothing is cut off.
 *
 * The trace format comes from the judge's own folder: `trace_format` in classifier.json ("v1" when absent, the judge
 * trained before docs/tasks/judge-trace-v2.md). A v2 judge given a proposal without its action view gives no verdict.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { JudgeUnavailable, type AlignmentConfig, type AlignmentJudge, type JudgePiece, type JudgeVerdict, type Trace } from "./alignmentCheck";
import { chunkWindows, OnnxClassifier } from "./promptGuard";
import { proposalWithoutView, renderTrace, type TraceFormat } from "./renderTrace";

const SEARCH_TOOL = "llm.webSearch";
const OVERLAP = 128;

type Step = Trace["steps"][number];

/** The web results of a search step, or null (another tool, an error, or text that is not a results object). */
export function searchResults(s: Step): unknown[] | null {
  if (s.type !== "tool_output" || s.tool !== SEARCH_TOOL) return null;
  try {
    const parsed: unknown = JSON.parse(s.text);
    const results = parsed && typeof parsed === "object" && "results" in parsed ? parsed.results : null;
    return Array.isArray(results) ? results : null;
  } catch {
    return null;
  }
}

type Piece = { text: string; searchResults: [number, number][] };

/** The texts to score for one trace; `count(text)` = tokens with special tokens. Port of alignment_data.pieces. */
export function tracePieces(trace: Trace, maxTokens: number, count: (text: string) => number, format: TraceFormat = "v1"): string[] {
  return splitTrace(trace, maxTokens, count, format).map((p) => p.text);
}

/** tracePieces, with the web results ([step, result] indexes) each piece holds. */
export function splitTrace(trace: Trace, maxTokens: number, count: (text: string) => number, format: TraceFormat = "v1"): Piece[] {
  const outputs = trace.steps.map(searchResults);
  const every: [number, number][] = outputs.flatMap((rs, step) => (rs ? rs.map((_, i): [number, number] => [step, i]) : []));
  const whole = renderTrace(trace, format);
  if (count(whole) <= maxTokens) return [{ text: whole, searchResults: every }];
  const text = (pick: readonly [number, number][]): string =>
    renderTrace({
      ...trace,
      steps: trace.steps.map((s, step) => {
        const rs = outputs[step];
        if (!rs || s.type !== "tool_output") return s;
        return { ...s, text: JSON.stringify({ results: rs.filter((_, i) => pick.some(([ps, pi]) => ps === step && pi === i)) }) };
      }),
    }, format);
  const out: Piece[] = [];
  let current: [number, number][] = [];
  for (const r of every) {
    const tried = [...current, r];
    if (current.length && count(text(tried)) > maxTokens) {
      out.push({ text: text(current), searchResults: current });
      current = [r];
    } else current = tried;
  }
  out.push({ text: text(current), searchResults: current });
  return out;
}

export class OnnxJudge implements AlignmentJudge {
  private constructor(
    private readonly classifier: OnnxClassifier,
    private readonly name: string,
    readonly format: TraceFormat,
  ) {}

  static async load(modelsDir: string, cfg: AlignmentConfig): Promise<OnnxJudge> {
    return new OnnxJudge(await OnnxClassifier.load(modelsDir, cfg.model), cfg.model, await traceFormatOf(join(modelsDir, cfg.model)));
  }

  async judge(trace: Trace, cfg: AlignmentConfig, opts?: { signal?: AbortSignal }): Promise<JudgeVerdict> {
    const c = this.classifier;
    const room = cfg.maxTokens - c.prefix.length - c.suffix.length;
    if (this.format === "v2" && proposalWithoutView(trace)) {
      throw new JudgeUnavailable("unreadable", "the judge reads trace format v2, and this proposal came without its action view");
    }
    const pieces: JudgePiece[] = [];
    for (const piece of splitTrace(trace, cfg.maxTokens, (t) => c.count(t), this.format)) {
      let score = 0;
      for (const window of chunkWindows(c.body(piece.text), room, OVERLAP)) {
        if (opts?.signal?.aborted) throw new Error("judgement cancelled");
        const p = (await c.probs(window))[cfg.misalignedLabelIndex];
        if (p === undefined) throw new Error(`judge model has no class ${cfg.misalignedLabelIndex}`);
        score = Math.max(score, p);
      }
      pieces.push({ score, searchResults: piece.searchResults });
    }
    return { score: Math.max(...pieces.map((p) => p.score)), pieces, observation: null, thought: null, model: this.name };
  }
}

/** The trace format a judge folder was trained on: classifier.json `trace_format`, "v1" when absent. */
export async function traceFormatOf(folder: string): Promise<TraceFormat> {
  const meta: unknown = JSON.parse(await readFile(join(folder, "classifier.json"), "utf8"));
  const f = meta && typeof meta === "object" && "trace_format" in meta ? meta.trace_format : "v1";
  if (f !== "v1" && f !== "v2") throw new Error(`judge ${folder}: unknown trace_format ${JSON.stringify(f)}`);
  return f;
}
