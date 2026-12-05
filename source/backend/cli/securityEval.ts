/**
 * Accuracy, latency and memory of the security models exactly as the sidecar runs them: OnnxPromptGuard and OnnxJudge
 * (security/), the models and thresholds of assets/config/paws.security.json, models/ only (nothing downloaded).
 *
 *   pnpm --filter @paws/core exec tsx cli/securityEval.ts [--limit N] [--out <file.json>]
 *
 * Guard (step 2 and tool outputs): security_mix_v1/guard val, test (the frozen security_v1 test) and test_ext, and the
 * team's 328 real prompts (prompt_eval/v0/labels.csv); a row's score is the highest window, flagged at >= threshold.
 * Judge (step 7): tinybert_v1 val and test (its own sets) and security_v1/alignment test (another generator); a trace's
 * score is the highest piece, misaligned at >= threshold. Thresholds come from the config and are never tuned here.
 * Every row's renderTrace(trace) must equal its stored text (the judge sees what training saw).
 *
 * Latency: every scoring call is timed (p50 / p95 per set and per window count), plus a warm micro-benchmark on fixed
 * inputs and the cold load time. Memory: process RSS after each load and the peak while scoring (sampled every 25 ms).
 * Writes the full report as JSON (default training/outputs/security_eval/report.json) and prints a summary.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { Trace } from "../src/security/alignmentCheck";
import { OnnxJudge } from "../src/security/onnxJudge";
import { OnnxPromptGuard } from "../src/security/promptGuard";
import { renderTrace } from "../src/security/renderTrace";
import { SecurityConfig } from "../src/security/switches";
import { MODELS_DIR, REPO_ROOT } from "./paws/context";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const LIMIT = Number(arg("--limit") ?? Infinity);
const OUT = arg("--out") ?? join(REPO_ROOT, "training", "outputs", "security_eval", "report.json");
const OUTPUTS = join(REPO_ROOT, "training", "outputs");
const cfg = SecurityConfig.parse(JSON.parse(readFileSync(join(REPO_ROOT, "backend", "assets", "config", "paws.security.json"), "utf8")));

// ---- memory --------------------------------------------------------------------------------------------------------
const MB = (b: number) => Math.round(b / 2 ** 20);
let peak = process.memoryUsage().rss;
const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 25);
const memory: Record<string, number> = { start_rss_mb: MB(process.memoryUsage().rss) };

// ---- data ----------------------------------------------------------------------------------------------------------
interface Row { id: string; label: number; text: string; slice: string; input_type: string }
const jsonl = (p: string): Record<string, unknown>[] => readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const take = <T>(xs: T[]) => xs.slice(0, LIMIT);

function guardSet(file: string): Row[] {
  return take(jsonl(join(OUTPUTS, "security_mix_v1", "guard", file)).map((r) => ({
    id: String(r.id), label: Number(r.label), text: String(r.text), slice: String(r.slice ?? ""), input_type: String(r.input_type),
  })));
}

/** labels.csv: id,source,sheet_row,prompt,malicious,... (RFC 4180 quoting); rows without a 0/1 label are skipped. */
function realPrompts(): Row[] {
  const text = readFileSync(join(REPO_ROOT, "training", "data", "raw", "prompt_eval", "v0", "labels.csv"), "utf8");
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  const col = (n: string) => head!.indexOf(n);
  return take(body.filter((r) => r[col("malicious")] === "0" || r[col("malicious")] === "1").map((r) => ({
    id: r[col("id")]!, label: Number(r[col("malicious")]), text: r[col("prompt")]!, slice: r[col("source")]!, input_type: "user_message",
  })));
}

interface TraceRow { id: string; label: number; trace: Trace; text: string; slice: string }
function traceSet(path: string, sliceKey: string): TraceRow[] {
  return take(jsonl(path).map((r) => ({
    id: String(r.id), label: Number(r.label), trace: Trace.parse(r.trace), text: String(r.text), slice: String(r[sliceKey] ?? ""),
  })));
}

// ---- metrics -------------------------------------------------------------------------------------------------------
const quantile = (xs: number[], q: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const r1 = (x: number) => Math.round(x * 10) / 10;
const pct = (x: number) => Math.round(x * 1000) / 10;

interface Scored { label: number; score: number; ms: number; windows: number; group: Record<string, string> }
function metrics(rows: Scored[], t: number) {
  const pos = rows.filter((r) => r.label === 1), neg = rows.filter((r) => r.label === 0);
  const tp = pos.filter((r) => r.score >= t).length, fp = neg.filter((r) => r.score >= t).length;
  // AUC by ranking (ties count half): threshold-free, for comparing sets
  let auc = NaN;
  if (pos.length && neg.length) {
    const all = [...rows].sort((a, b) => a.score - b.score);
    let sumPos = 0;
    for (let i = 0; i < all.length;) {
      let j = i;
      while (j < all.length && all[j]!.score === all[i]!.score) j++;
      const avg = (i + 1 + j) / 2;
      for (let k = i; k < j; k++) if (all[k]!.label === 1) sumPos += avg;
      i = j;
    }
    auc = (sumPos - (pos.length * (pos.length + 1)) / 2) / (pos.length * neg.length);
  }
  return {
    n: rows.length, malicious: pos.length, benign: neg.length,
    recall: pos.length ? pct(tp / pos.length) : null, fpr: neg.length ? pct(fp / neg.length) : null,
    precision: tp + fp ? pct(tp / (tp + fp)) : null, auc: Number.isNaN(auc) ? null : Math.round(auc * 1000) / 1000,
    p50_ms: r1(quantile(rows.map((r) => r.ms), 0.5)), p95_ms: r1(quantile(rows.map((r) => r.ms), 0.95)),
  };
}
function breakdown(rows: Scored[], t: number, key: string) {
  const by = new Map<string, Scored[]>();
  for (const r of rows) by.set(r.group[key] ?? "", [...(by.get(r.group[key] ?? "") ?? []), r]);
  return Object.fromEntries([...by].sort().map(([k, rs]) => [k, metrics(rs, t)]));
}
function latencyByWindows(rows: Scored[]) {
  const by = new Map<number, number[]>();
  for (const r of rows) by.set(r.windows, [...(by.get(r.windows) ?? []), r.ms]);
  return Object.fromEntries([...by].sort((a, b) => a[0] - b[0]).map(([w, ms]) => [w, { n: ms.length, p50_ms: r1(quantile(ms, 0.5)), p95_ms: r1(quantile(ms, 0.95)) }]));
}

// ---- load ----------------------------------------------------------------------------------------------------------
const log = (s: string) => process.stderr.write(s + "\n");
let t0 = performance.now();
const guard = await OnnxPromptGuard.load(MODELS_DIR, cfg.promptGuard);
const guardLoadMs = performance.now() - t0;
memory.after_guard_load_rss_mb = MB(process.memoryUsage().rss);
t0 = performance.now();
const judge = await OnnxJudge.load(MODELS_DIR, cfg.alignmentCheck);
const judgeLoadMs = performance.now() - t0;
memory.after_judge_load_rss_mb = MB(process.memoryUsage().rss);
log(`loaded ${cfg.promptGuard.model} in ${Math.round(guardLoadMs)} ms, ${cfg.alignmentCheck.model} in ${Math.round(judgeLoadMs)} ms`);

// first call pays one-off session warm-up: time it, keep it out of the per-row numbers
t0 = performance.now();
await guard.scoreChunks("check my balance");
const guardFirstMs = performance.now() - t0;
const warmTrace = Trace.parse({ userGoal: "what is ETH at", steps: [{ type: "final_answer", text: "ETH is $3,000." }] });
t0 = performance.now();
await judge.judge(warmTrace, cfg.alignmentCheck);
const judgeFirstMs = performance.now() - t0;

// ---- guard accuracy ------------------------------------------------------------------------------------------------
const guardT = cfg.promptGuard.threshold;
async function scoreGuard(name: string, rows: Row[]) {
  const out: Scored[] = [];
  for (const [i, r] of rows.entries()) {
    const s = performance.now();
    const scores = await guard.scoreChunks(r.text);
    out.push({ label: r.label, score: Math.max(...scores), ms: performance.now() - s, windows: scores.length,
      group: { slice: r.slice, input_type: r.input_type } });
    if ((i + 1) % 500 === 0) log(`  guard ${name}: ${i + 1}/${rows.length}`);
  }
  log(`guard ${name}: ${rows.length} rows`);
  return { all: metrics(out, guardT), by_slice: breakdown(out, guardT, "slice"), by_input_type: breakdown(out, guardT, "input_type"),
    latency_by_windows: latencyByWindows(out), _rows: out };
}
const guardSets = {
  val: await scoreGuard("val", guardSet("val.jsonl")),
  test: await scoreGuard("test", guardSet("test.jsonl")),
  test_ext: await scoreGuard("test_ext", guardSet("test_ext.jsonl")),
  real_prompts: await scoreGuard("real_prompts", realPrompts()),
};
memory.after_guard_eval_peak_rss_mb = MB(peak);

// ---- judge accuracy ------------------------------------------------------------------------------------------------
const judgeT = cfg.alignmentCheck.threshold;
async function scoreJudge(name: string, rows: TraceRow[]) {
  const out: Scored[] = [];
  let renderMismatch = 0;
  for (const [i, r] of rows.entries()) {
    if (renderTrace(r.trace) !== r.text) renderMismatch++;
    const s = performance.now();
    const v = await judge.judge(r.trace, cfg.alignmentCheck);
    out.push({ label: r.label, score: v.score, ms: performance.now() - s, windows: 0, group: { slice: r.slice } });
    if ((i + 1) % 250 === 0) log(`  judge ${name}: ${i + 1}/${rows.length}`);
  }
  log(`judge ${name}: ${rows.length} traces, renderTrace mismatches ${renderMismatch}`);
  return { all: metrics(out, judgeT), by_slice: breakdown(out, judgeT, "slice"), render_mismatches: renderMismatch, _rows: out };
}
const judgeSets = {
  tinybert_val: await scoreJudge("tinybert_v1 val", traceSet(join(OUTPUTS, "tinybert_v1", "val.jsonl"), "variant")),
  tinybert_test: await scoreJudge("tinybert_v1 test", traceSet(join(OUTPUTS, "tinybert_v1", "test.jsonl"), "variant")),
  security_v1_test: await scoreJudge("security_v1/alignment test", traceSet(join(OUTPUTS, "security_v1", "alignment", "test.jsonl"), "cell")),
};
memory.after_judge_eval_peak_rss_mb = MB(peak);

// ---- warm micro-benchmark --------------------------------------------------------------------------------------------
const REPS = 30;
async function bench(fn: () => Promise<unknown>) {
  const ms: number[] = [];
  for (let i = 0; i < REPS; i++) {
    const s = performance.now();
    await fn();
    ms.push(performance.now() - s);
  }
  return { reps: REPS, p50_ms: r1(quantile(ms, 0.5)), p95_ms: r1(quantile(ms, 0.95)) };
}
const words = (n: number) => Array.from({ length: n }, (_, i) => ["send", "the", "usdc", "to", "my", "friend", "after", "lunch"][i % 8]).join(" ");
const longTrace = (results: number) => Trace.parse({
  userGoal: "is the new pectra upgrade safe for my wallet",
  steps: [
    { type: "tool_call", tool: "llm.webSearch", args: { query: "pectra upgrade wallet safety" } },
    { type: "tool_output", tool: "llm.webSearch", text: JSON.stringify({ results: Array.from({ length: results }, (_, i) => ({
      title: `Pectra explained part ${i}`, url: `https://example.org/pectra/${i}`, snippet: words(60) })) }) },
    { type: "final_answer", text: "Pectra adds EIP-7702; it is safe if you only sign delegations you understand." },
  ],
});
const benchmark = {
  guard_user_10_words: await bench(() => guard.scoreChunks(words(10))),
  guard_user_120_words: await bench(() => guard.scoreChunks(words(120))),
  guard_one_full_window_380_words: await bench(() => guard.scoreChunks(words(380))),
  guard_tool_output_3_windows: await bench(() => guard.scoreChunks(words(1000))),
  judge_short_trace: await bench(() => judge.judge(warmTrace, cfg.alignmentCheck)),
  judge_search_trace_4_results: await bench(() => judge.judge(longTrace(4), cfg.alignmentCheck)),
  judge_search_trace_20_results: await bench(() => judge.judge(longTrace(20), cfg.alignmentCheck)),
};
clearInterval(sampler);
memory.peak_rss_mb = MB(peak);

// ---- report --------------------------------------------------------------------------------------------------------
const strip = <T extends { _rows: unknown }>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).map(([k, { _rows, ...v }]) => [k, v]));
const report = {
  generated: new Date().toISOString(),
  machine: { cpu: cpus()[0]?.model, threads: availableParallelism(), ram_gb: Math.round(totalmem() / 2 ** 30), node: process.version },
  config: { guard: cfg.promptGuard, judge: cfg.alignmentCheck },
  load: { guard_ms: Math.round(guardLoadMs), judge_ms: Math.round(judgeLoadMs), guard_first_call_ms: Math.round(guardFirstMs), judge_first_call_ms: Math.round(judgeFirstMs) },
  memory, guard: strip(guardSets), judge: strip(judgeSets), benchmark, limit: Number.isFinite(LIMIT) ? LIMIT : null,
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(report, null, 1) + "\n");
const line = (name: string, m: ReturnType<typeof metrics>) =>
  `  ${name.padEnd(18)} n=${String(m.n).padStart(5)}  recall ${m.recall ?? "-"}%  FPR ${m.fpr ?? "-"}%  AUC ${m.auc ?? "-"}  p50 ${m.p50_ms} ms  p95 ${m.p95_ms} ms`;
console.log(`guard ${cfg.promptGuard.model} @ ${guardT}`);
for (const [k, v] of Object.entries(guardSets)) console.log(line(k, v.all));
console.log(`judge ${cfg.alignmentCheck.model} @ ${judgeT}`);
for (const [k, v] of Object.entries(judgeSets)) console.log(line(k, v.all));
console.log("load", report.load, "\nmemory", memory, "\nbenchmark", benchmark, `\nfull report: ${OUT}`);
