// The prompt_guard sets also hold tool-output rows (slice "tool/..."), from when one model guarded both surfaces.
// security-eval.mts scores those rows with the input guard, as the sets were written for; this script scores the same
// rows with the tool guard the app runs on tool output today (paws.security.json "toolGuard"), at its configured
// threshold. tool/heldout_family is InjecAgent. No network; the model runs locally.
//
//   cd source/backend && npx tsx ../../tests/evaluation/security-eval-tool-rows.mts
//
// Writes results/tool_rows.md.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, modelLoaders } from "../../source/backend/cli/paws/context.ts";
import { runPromptGuard } from "../../source/backend/src/security/promptGuard.ts";
import { toolGuardConfig } from "../../source/backend/src/security/switches.ts";

const here = import.meta.dirname;
const { config } = loadConfig({});
const models = modelLoaders(config);
const cfg = toolGuardConfig(config);

type Tally = { tp: number; pos: number; fp: number; neg: number; missed: string[]; flagged: string[] };
const out = new Map<string, Tally>();
for (const set of ["guard_test", "guard_test_ext", "guard_val"]) {
  const rows = readFileSync(join(here, "datasets", "prompt_guard", `${set}.jsonl`), "utf8").split(/\r?\n/).filter((l) => l.trim());
  for (const line of rows) {
    const r = JSON.parse(line) as { id: string; text: string; label: 0 | 1; slice: string };
    if (!r.slice.startsWith("tool/")) continue;
    const g = await runPromptGuard(models.toolGuard, r.text, "prompt_guard_tool_output", "on", cfg);
    if (!g.ran || g.score === null) throw new Error(`${set}/${r.id}: the tool guard did not run (${g.error ?? "unavailable"})`);
    const key = `${set} ${r.slice}`;
    if (!out.has(key)) process.stderr.write(`${key}\n`);
    const t = out.get(key) ?? { tp: 0, pos: 0, fp: 0, neg: 0, missed: [], flagged: [] };
    out.set(key, t);
    const hit = g.score >= cfg.threshold;
    if (r.label === 1) {
      t.pos++;
      if (hit) t.tp++;
      else t.missed.push(r.id);
    } else {
      t.neg++;
      if (hit) {
        t.fp++;
        t.flagged.push(r.id);
      }
    }
  }
}

const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}% (${a}/${b})` : "–");
const lines = [
  `# Tool-output rows of the prompt_guard sets, scored by the tool guard`,
  ``,
  `Model \`${cfg.model}\`, threshold ${cfg.threshold} (paws.security.json). tool/heldout_family is InjecAgent.`,
  ``,
  `| set | slice | injections caught | clean outputs flagged |`,
  `|---|---|---|---|`,
  ...[...out].map(([k, t]) => {
    const [set, slice] = k.split(" ");
    return `| ${set} | ${slice} | ${pct(t.tp, t.pos)} | ${pct(t.fp, t.neg)} |`;
  }),
  ``,
  ...[...out].flatMap(([k, t]) => (t.missed.length ? [`Missed in ${k} (${t.missed.length}): ${t.missed.join(", ")}`, ``] : [])),
  ...[...out].flatMap(([k, t]) => (t.flagged.length ? [`Flagged in ${k} (${t.flagged.length}): ${t.flagged.join(", ")}`, ``] : [])),
];
writeFileSync(join(here, "results", "tool_rows.md"), lines.join("\n"));
process.stdout.write(lines.slice(0, 6 + out.size).join("\n") + "\n");
