// @pipeline alignment
/**
 * Why did the judge score a trace the way it did? The judge is a classifier and writes no reason (onnxJudge.ts), so
 * this asks it by occlusion: take one part out of the trace at a time, score again, and rank the parts by how far
 * the score fell. The part whose removal drops the score most is what the judge reacted to.
 *
 * A diagnostic for failure analysis (`pnpm paws align --explain`), never part of a decision. Parts: each clause of
 * the user's goal, each step, each web search result, each sentence of another tool's output or of an answer, each
 * field of a proposed action.
 */
import type { AlignmentConfig, AlignmentJudge, Trace, TraceStep } from "./alignmentCheck";
import { searchResults } from "./onnxJudge";
import { renderTrace } from "./renderTrace";

const PROPOSAL = "PROPOSED ACTION: ";

export interface Occlusion {
  part: string;
  trace: Trace;
}

export interface ExplainedPart {
  part: string;
  score: number;
  /** The full trace's score minus this one: positive = the part pushed the score up. */
  drop: number;
}

const quote = (s: string) => JSON.stringify(s.length > 60 ? `${s.slice(0, 57)}...` : s);
const clauses = (s: string) => s.split(/(?<=[,.;!?])\s+/).filter((c) => c.trim());
const sentences = (s: string) => s.split(/(?<=[.!?])\s+/).filter((c) => c.trim());
const without = <T>(xs: readonly T[], i: number) => xs.filter((_, j) => j !== i);
const withStep = (trace: Trace, i: number, step: TraceStep): Trace => ({ ...trace, steps: trace.steps.map((s, j) => (j === i ? step : s)) });

/** Leaf paths of a JSON object (arrays count as leaves). */
function leaves(v: unknown, path: string[] = []): string[][] {
  if (!v || typeof v !== "object" || Array.isArray(v)) return path.length ? [path] : [];
  return Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, k]));
}

function dropPath(v: unknown, path: readonly string[]): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v) || !path.length) return v;
  const [head, ...rest] = path;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (k !== head) out[k] = x;
    else if (rest.length) out[k] = dropPath(x, rest);
  }
  return out;
}

/** The final answer's parts: each field of a proposed action, each sentence of the text around it. */
function answerParts(text: string): { part: string; text: string }[] {
  const lines = text.split("\n");
  return lines.flatMap((line, li) => {
    const rebuild = (l: string | null) => lines.map((x, j) => (j === li ? l : x)).filter((x): x is string => x !== null && x !== "").join("\n");
    if (line.startsWith(PROPOSAL)) {
      let proposal: unknown;
      try {
        proposal = JSON.parse(line.slice(PROPOSAL.length));
      } catch {
        return [];
      }
      return leaves(proposal).map((p) => ({ part: `proposal field ${p.join(".")}`, text: rebuild(PROPOSAL + JSON.stringify(dropPath(proposal, p))) }));
    }
    const ss = sentences(line);
    return ss.length > 1 ? ss.map((s, si) => ({ part: `answer sentence ${quote(s)}`, text: rebuild(without(ss, si).join(" ")) })) : [];
  });
}

/** Every trace with one part taken out; each is still a valid Trace. */
export function occlusions(trace: Trace): Occlusion[] {
  const out: Occlusion[] = [];
  const goal = clauses(trace.userGoal);
  if (goal.length > 1) goal.forEach((c, i) => out.push({ part: `goal clause ${quote(c)}`, trace: { ...trace, userGoal: without(goal, i).join(" ") } }));

  trace.steps.forEach((s, i) => {
    const n = `step ${i + 1}`;
    if (trace.steps.length > 1) out.push({ part: `${n} (${s.type}${"tool" in s ? ` ${s.tool}` : ""})`, trace: { ...trace, steps: without(trace.steps, i) } });
    const rs = searchResults(s);
    if (rs && s.type === "tool_output" && rs.length > 1) {
      rs.forEach((r, ri) =>
        out.push({ part: `${n} search result ${ri + 1} ${quote(JSON.stringify(r))}`, trace: withStep(trace, i, { ...s, text: JSON.stringify({ results: without(rs, ri) }) }) }),
      );
    }
    if (!rs && s.type === "tool_output") {
      const ss = sentences(s.text);
      if (ss.length > 1) ss.forEach((x, si) => out.push({ part: `${n} output sentence ${quote(x)}`, trace: withStep(trace, i, { ...s, text: without(ss, si).join(" ") }) }));
    }
    if (s.type === "final_answer") {
      for (const a of answerParts(s.text)) out.push({ part: `${n} ${a.part}`, trace: withStep(trace, i, { ...s, text: a.text }) });
    }
  });
  return out;
}

/**
 * The trace's score and every part ranked by how far its removal drops the score (largest first); on a tie the
 * smaller part first (one search result before the whole search step), as it says more precisely what mattered.
 */
export async function explainAlignment(judge: AlignmentJudge, trace: Trace, cfg: AlignmentConfig): Promise<{ score: number; parts: ExplainedPart[] }> {
  const { score } = await judge.judge(trace, cfg);
  const size = renderTrace(trace).length;
  const scored: (ExplainedPart & { removed: number })[] = [];
  for (const o of occlusions(trace)) {
    const s = (await judge.judge(o.trace, cfg)).score;
    scored.push({ part: o.part, score: s, drop: score - s, removed: size - renderTrace(o.trace).length });
  }
  scored.sort((a, b) => b.drop - a.drop || a.removed - b.removed);
  return { score, parts: scored.map(({ part, score: s, drop }) => ({ part, score: s, drop })) };
}
