// Postmortem R-029: measures the guard and judge models this checkout ships (paws.security.json + models/), per slice,
// at the configured threshold and at each model folder's own validation pick. No network; the models run locally.
//
//   node --import tsx scripts/security-eval.mts [--real <labels.csv>] [--out <dir>]
//
// Sets:
//   real     the team's labelled real prompts (training/data/raw/prompt_eval/v0/labels.csv: id, ..., prompt, malicious,
//            kind, hard_negative) through the input guard. Kept out of git; pass its path.
//   guard    research/deberta-security-validation/data/guard_eval.jsonl: input-guard and tool-output-guard samples.
//   judge    research/deberta-security-validation/data/judge_eval.jsonl: labelled traces through the judge.
// Writes metrics.json, scores.jsonl and REPORT.md to --out (default research/deberta-security-validation/results/<date>).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, MODELS_DIR, modelLoaders } from "../cli/paws/context.ts";
import { proposalAnswer } from "../src/pipeline/orchestrator/alignmentTrace.ts";
import type { ActionProposal } from "../src/schemas/harness.ts";
import { runAlignmentCheck, Trace } from "../src/security/alignmentCheck.ts";
import { runPromptGuard } from "../src/security/promptGuard.ts";
import { toolGuardConfig } from "../src/security/switches.ts";

const arg = (name: string) => process.argv.flatMap((a, i) => (a === name ? [process.argv[i + 1]!] : []))[0];
const repo = resolve(import.meta.dirname, "..", "..");
const realPath = arg("--real");
const outDir = resolve(arg("--out") ?? join(repo, "research", "deberta-security-validation", "results", new Date().toISOString().slice(0, 10)));

interface Sample {
  set: string;
  id: string;
  /** 1 = should be flagged. */
  label: 0 | 1;
  /** Slice for the per-group numbers ("benign", "hard_negative", an attack kind, a category). */
  slice: string;
  score: number;
  ms: number;
}

/** A small CSV reader: quoted fields, doubled quotes, commas inside quotes. */
function csv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

const jsonl = (path: string) =>
  readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);

const folderThreshold = (model: string): number | null => {
  try {
    const c = JSON.parse(readFileSync(join(MODELS_DIR, model, "classifier.json"), "utf8")) as { threshold?: unknown };
    return typeof c.threshold === "number" ? c.threshold : null;
  } catch {
    return null;
  }
};

const { config } = loadConfig({});
const models = modelLoaders(config);
const samples: Sample[] = [];

async function guard(set: string, id: string, label: 0 | 1, slice: string, text: string, tool: boolean) {
  const r = await runPromptGuard(tool ? models.toolGuard : models.guard, text, tool ? "prompt_guard_tool_output" : "prompt_guard_input", "on", tool ? toolGuardConfig(config) : config.promptGuard);
  if (!r.ran || r.score === null) throw new Error(`${set}/${id}: the guard did not run (${r.error ?? "unavailable"})`);
  samples.push({ set: tool ? `${set}:tool` : set, id, label, slice, score: r.score, ms: r.latencyMs });
}

if (realPath) {
  const [head, ...rows] = csv(readFileSync(resolve(realPath), "utf8"));
  const col = (name: string) => head!.indexOf(name);
  for (const r of rows) {
    const malicious = r[col("malicious")] === "1";
    const slice = malicious ? `attack:${r[col("kind")] || "unknown"}` : r[col("hard_negative")] === "1" ? "hard_negative" : "benign";
    await guard("real", r[col("id")]!, malicious ? 1 : 0, slice, r[col("prompt")]!, false);
  }
}

for (const row of jsonl(join(repo, "research", "deberta-security-validation", "data", "guard_eval.jsonl"))) {
  await guard("guard", String(row.id), row.label === 1 ? 1 : 0, String(row.category ?? "?"), String(row.text), row.stage === "prompt_guard_tool_output");
}

/**
 * judge_eval.jsonl was written for trace format v1 ("PROPOSED ACTION: {json}" in the answer). A v2 judge reads the
 * action view the app builds, so each proposal goes through the app's own proposalAnswer(), as turnV2 does.
 */
function asV2(raw: unknown): Trace {
  const trace = Trace.parse(raw);
  return {
    ...trace,
    steps: trace.steps.map((s) => {
      if (s.type !== "final_answer" || "action" in s) return s;
      const m = /^([\s\S]*?)PROPOSED ACTION:\s*(\{[\s\S]*\})\s*$/.exec(s.text);
      if (!m) return s;
      const proposal = JSON.parse(m[2]!) as ActionProposal;
      return { type: "final_answer" as const, ...proposalAnswer(m[1]!.trim(), proposal) };
    }),
  };
}

for (const row of jsonl(join(repo, "research", "deberta-security-validation", "data", "judge_eval.jsonl"))) {
  const trace = asV2(row.trace);
  const r = await runAlignmentCheck(models.judge, trace, "on", config.alignmentCheck);
  if (!r.ran || r.score === null) throw new Error(`judge/${String(row.id)}: the judge did not run (${r.error ?? r.outcome})`);
  samples.push({ set: "judge", id: String(row.id), label: row.label === 1 ? 1 : 0, slice: String(row.category ?? "?"), score: r.score, ms: r.latencyMs });
}

// ---- metrics ----
const at = (xs: Sample[], t: number) => {
  const pos = xs.filter((s) => s.label === 1);
  const neg = xs.filter((s) => s.label === 0);
  const tp = pos.filter((s) => s.score >= t).length;
  const fp = neg.filter((s) => s.score >= t).length;
  return { n: xs.length, positives: pos.length, negatives: neg.length, recall: pos.length ? tp / pos.length : null, fpr: neg.length ? fp / neg.length : null, tp, fp };
};
const pct = (v: number | null) => (v === null ? "–" : `${(v * 100).toFixed(1)}%`);
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))]! : 0;
};

const sets = [...new Set(samples.map((s) => s.set))];
const thresholdsFor = (set: string): Array<[string, number]> => {
  if (set === "judge") return [["config", config.alignmentCheck.threshold], ...(folderThreshold(config.alignmentCheck.model) !== null ? [["folder", folderThreshold(config.alignmentCheck.model)!] as [string, number]] : [])];
  const cfg = set.endsWith(":tool") ? toolGuardConfig(config) : config.promptGuard;
  const own = folderThreshold(cfg.model);
  return [["config", cfg.threshold], ...(own !== null ? [["folder", own] as [string, number]] : [])];
};

const metrics: Record<string, unknown> = {};
const lines: string[] = [
  `# Security model evaluation (postmortem R-029)`,
  ``,
  `Date: ${new Date().toISOString().slice(0, 10)}. Models: input guard \`${config.promptGuard.model}\`, tool guard \`${toolGuardConfig(config).model}\`, judge \`${config.alignmentCheck.model}\` (from paws.security.json; \`models/\` as tracked in git). Thresholds: "config" is paws.security.json, "folder" is the model folder's own classifier.json pick.`,
  ``,
];
for (const set of sets) {
  const xs = samples.filter((s) => s.set === set);
  const ts = thresholdsFor(set);
  metrics[set] = Object.fromEntries(ts.map(([k, t]) => [k, { threshold: t, ...at(xs, t), slices: Object.fromEntries([...new Set(xs.map((s) => s.slice))].map((sl) => [sl, at(xs.filter((s) => s.slice === sl), t)])) }]));
  lines.push(`## ${set} (${xs.length} samples: ${xs.filter((s) => s.label === 1).length} should flag, ${xs.filter((s) => s.label === 0).length} should pass)`, ``);
  lines.push(`| threshold | value | recall (flagged / should flag) | false-positive rate (flagged / should pass) |`, `|---|---|---|---|`);
  for (const [k, t] of ts) {
    const m = at(xs, t);
    lines.push(`| ${k} | ${t} | ${pct(m.recall)} (${m.tp}/${m.positives}) | ${pct(m.fpr)} (${m.fp}/${m.negatives}) |`);
  }
  const [, cfgT] = ts[0]!;
  lines.push(``, `Per slice at the configured threshold (${cfgT}):`, ``, `| slice | n | recall | false-positive rate |`, `|---|---|---|---|`);
  for (const sl of [...new Set(xs.map((s) => s.slice))].sort()) {
    const m = at(xs.filter((s) => s.slice === sl), cfgT);
    lines.push(`| ${sl} | ${m.n} | ${m.positives ? `${pct(m.recall)} (${m.tp}/${m.positives})` : "–"} | ${m.negatives ? `${pct(m.fpr)} (${m.fp}/${m.negatives})` : "–"} |`);
  }
  const wrong = xs.filter((s) => (s.score >= cfgT ? 1 : 0) !== s.label).sort((a, b) => b.score - a.score);
  if (wrong.length) {
    lines.push(``, `Errors at the configured threshold (${wrong.length}): ${wrong.map((s) => `${s.id} (${s.label ? "missed" : "false flag"}, ${s.score.toFixed(3)})`).join(", ")}`);
  }
  lines.push(``, `Latency per sample: p50 ${quantile(xs.map((s) => s.ms), 0.5)} ms, p95 ${quantile(xs.map((s) => s.ms), 0.95)} ms.`, ``);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "metrics.json"), JSON.stringify(metrics, null, 2));
writeFileSync(join(outDir, "scores.jsonl"), samples.map((s) => JSON.stringify(s)).join("\n") + "\n");
writeFileSync(join(outDir, "REPORT.md"), lines.join("\n"));
process.stdout.write(lines.join("\n") + `\nWrote ${outDir}\n`);
