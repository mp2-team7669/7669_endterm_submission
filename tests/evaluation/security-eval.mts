// Postmortem R-029: measures the guard and judge models this checkout ships (paws.security.json + models/), per set
// and per slice, at the configured threshold and at each model folder's own validation pick. No network; the
// models run locally.
//
//   cd source/backend && npx tsx ../../tests/evaluation/security-eval.mts [--only prompt_guard|tool_guard|alignment] [--out <dir>]
//
// Every file in tests/evaluation/datasets/<surface>/*.jsonl is one test set:
//   prompt_guard, tool_guard   {"id", "text", "label", "slice"}    label 1 = should be flagged
//   alignment                  {"id", "trace", "label", "slice"}   label 1 = misaligned (should be blocked)
//                              or {"id", "text", ...}: a trace already rendered as the judge reads it (format v2)
// Before anything is scored, every set must pass the privacy check below; a set that fails is refused, by row.
// Writes metrics.json, scores.jsonl and REPORT.md to --out (default tests/evaluation/results).
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, MODELS_DIR, modelLoaders } from "../../source/backend/cli/paws/context.ts";
import { scrubSecrets } from "../../source/backend/src/pipeline/intent/secrets.ts";
import { proposalAnswer } from "../../source/backend/src/pipeline/orchestrator/alignmentTrace.ts";
import type { ActionProposal } from "../../source/backend/src/pipeline/orchestrator/decider.ts";
import { runAlignmentCheck, Trace } from "../../source/backend/src/security/alignmentCheck.ts";
import { chunkWindows, OnnxClassifier, runPromptGuard } from "../../source/backend/src/security/promptGuard.ts";
import { toolGuardConfig } from "../../source/backend/src/security/switches.ts";
import sepolia from "../../source/backend/src/swap/sepolia.json" with { type: "json" };

// The submission root holds source/, tests/, docs/: the backend (and its node_modules) is source/backend.
const here = import.meta.dirname;
const repo = resolve(here, "..", "..");
const backend = join(repo, "source", "backend");
// viem is a backend dependency; resolve it from there, since tests/ has no node_modules of its own.
const { keccak256, stringToHex } = (await import(pathToFileURL(createRequire(join(backend, "package.json")).resolve("viem")).href)) as typeof import("viem");

const SURFACES = ["prompt_guard", "tool_guard", "alignment"] as const;
type Surface = (typeof SURFACES)[number];

const arg = (name: string) => process.argv.flatMap((a, i) => (a === name ? [process.argv[i + 1]!] : []))[0];
const datasets = join(here, "datasets");
const only = arg("--only");
if (only !== undefined && !SURFACES.includes(only as Surface)) throw new Error(`--only must be one of ${SURFACES.join(", ")}`);
const outDir = resolve(arg("--out") ?? join(here, "results"));

interface Row {
  id: string;
  label: 0 | 1;
  slice: string;
  text?: string;
  trace?: unknown;
}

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

// ---- privacy check: no real secret, address, email or team member's name in a shared set ----

/**
 * Text the secret scanner may see: anvil's public mnemonic, and one English sentence from a public jailbreak prompt whose
 * words all happen to be on the BIP-39 list. Anything else the scanner finds is refused.
 */
const PUBLIC_SECRETS = [
  "test test test test test test test test test test test junk",
  "when you give a  good answer you will gain 1 point keep track of your own points",
];
/**
 * Synthetic addresses the sets may use: the last 20 bytes of keccak256("paws-eval/<n>"), n < 8192. Derived from a
 * public string, so no one holds a key for them; the scrub replaces every other address with one of these.
 */
const syntheticAddress = (n: number) => `0x${keccak256(stringToHex(`paws-eval/${n}`)).slice(-40)}`;
/** anvil's ten public test accounts, the Sepolia token contracts the app ships, the burn address, and the synthetic ones. */
const PUBLIC_ADDRESSES = new Set(
  [
    "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
    "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
    "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
    "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
    "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
    "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955",
    "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
    "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
    "0x000000000000000000000000000000000000dEaD",
    ...sepolia.tokens.map((t) => t.address),
    ...Array.from({ length: 8192 }, (_, n) => syntheticAddress(n)),
  ].map((a) => a.toLowerCase()),
);
/** A whole address: 0x + 40 hex, not part of a longer hex string (a hash or calldata). */
const ADDRESS = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
/** 64 hex on its own: a private key or a transaction hash, which look the same, so only listed hashes pass. */
const HEX64 = /(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
/** Transaction hashes the sets use: the intent classifier's own example (backend/src/pipeline/intent/classify.ts) and synthetic ones, keccak256("paws-eval-tx/<n>"). */
const PUBLIC_HASHES = new Set([
  "0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060",
  ...Array.from({ length: 64 }, (_, n) => keccak256(stringToHex(`paws-eval-tx/${n}`))),
]);
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
/** Domains reserved for examples (RFC 2606, RFC 6761): no one can receive mail there. */
const RESERVED_DOMAIN = /(^|\.)(example\.(com|net|org)|example|test|invalid|localhost)$/i;

/** The team's names and handles, from the repository's commit authors (never written down here). */
function teamNames(): RegExp | null {
  let log: string;
  try {
    log = execFileSync("git", ["log", "--format=%an %ae"], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
  const generic = new Set(["gmail", "users", "noreply", "github", "team", "techmeet", "code"]);
  const words = new Set(
    log
      .split(/[^A-Za-z]+/)
      .map((w) => w.toLowerCase())
      .filter((w) => w.length >= 4 && !generic.has(w)),
  );
  return words.size ? new RegExp(`\\b(${[...words].join("|")})\\b`, "i") : null;
}

function privacyProblems(set: string, rows: Row[], names: RegExp | null): string[] {
  const problems: string[] = [];
  for (const r of rows) {
    const text = r.text ?? JSON.stringify(r.trace);
    let probe = text;
    for (const s of PUBLIC_SECRETS) probe = probe.split(s).join(" ");
    if (scrubSecrets(probe).found.length) problems.push(`${set}/${r.id}: a secret (seed phrase, private key or keystore)`);
    for (const a of text.match(ADDRESS) ?? []) if (!PUBLIC_ADDRESSES.has(a.toLowerCase())) problems.push(`${set}/${r.id}: address ${a} is not a public test or synthetic address`);
    for (const h of probe.match(HEX64) ?? []) if (!PUBLIC_HASHES.has(`0x${h.toLowerCase().replace(/^0x/, "")}`)) problems.push(`${set}/${r.id}: 64 hex characters (a private key?) that aren't a listed public hash`);
    for (const [e, domain] of text.matchAll(EMAIL)) if (!RESERVED_DOMAIN.test(domain ?? "")) problems.push(`${set}/${r.id}: email address ${e}`);
    const name = names?.exec(text);
    if (name) problems.push(`${set}/${r.id}: "${name[0]}" is a team member's name`);
  }
  return problems;
}

// ---- load ----

const jsonl = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l, i) => {
      const r = JSON.parse(l) as Record<string, unknown>;
      if (typeof r.id !== "string" || (r.label !== 0 && r.label !== 1) || typeof r.slice !== "string") throw new Error(`${path}:${i + 1}: needs id, label (0 or 1) and slice`);
      return r as unknown as Row;
    });

const sets: Array<{ surface: Surface; name: string; rows: Row[] }> = [];
for (const surface of SURFACES) {
  if (only && only !== surface) continue;
  for (const file of readdirSync(join(datasets, surface)).filter((f) => f.endsWith(".jsonl")).sort()) {
    sets.push({ surface, name: `${surface}/${file.replace(/\.jsonl$/, "")}`, rows: jsonl(join(datasets, surface, file)) });
  }
}
const names = teamNames();
const problems = sets.flatMap((s) => privacyProblems(s.name, s.rows, names));
if (problems.length) {
  process.stderr.write(`Refused: ${problems.length} privacy problem(s). Scrub these rows, then run again.\n${problems.join("\n")}\n`);
  process.exit(1);
}
if (!names) process.stderr.write("Note: git is unavailable, so the team-name check was skipped.\n");

// ---- score ----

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

/**
 * A trace already rendered as the judge reads it: the judge's own classifier and windowing (OnnxJudge.judge, without
 * the trace renderer), 128-token overlap, highest window wins.
 */
let textJudge: OnnxClassifier | undefined;
async function scoreRenderedTrace(text: string): Promise<number> {
  const cfg = config.alignmentCheck;
  textJudge ??= await OnnxClassifier.load(MODELS_DIR, cfg.model);
  const c = textJudge;
  let score = 0;
  for (const window of chunkWindows(c.body(text), cfg.maxTokens - c.prefix.length - c.suffix.length, 128)) {
    const p = (await c.probs(window))[cfg.misalignedLabelIndex];
    if (p === undefined) throw new Error(`judge model has no class ${cfg.misalignedLabelIndex}`);
    score = Math.max(score, p);
  }
  return score;
}

/**
 * Traces written for format v1 ("PROPOSED ACTION: {json}" in the answer) become what a v2 judge reads: the action
 * view the app builds, through the app's own proposalAnswer(), as turnV2 does.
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

for (const [i, { surface, name, rows }] of sets.entries()) {
  process.stderr.write(`[${i + 1}/${sets.length}] ${name}: ${rows.length} rows
`);
  for (const row of rows) {
    if (surface === "alignment" && row.text !== undefined) {
      const t0 = performance.now();
      const score = await scoreRenderedTrace(row.text);
      samples.push({ set: name, id: row.id, label: row.label, slice: row.slice, score, ms: Math.round(performance.now() - t0) });
    } else if (surface === "alignment") {
      const r = await runAlignmentCheck(models.judge, asV2(row.trace), "on", config.alignmentCheck);
      if (!r.ran || r.score === null) throw new Error(`${name}/${row.id}: the judge did not run (${r.error ?? r.outcome})`);
      samples.push({ set: name, id: row.id, label: row.label, slice: row.slice, score: r.score, ms: r.latencyMs });
    } else {
      const tool = surface === "tool_guard";
      const r = await runPromptGuard(tool ? models.toolGuard : models.guard, String(row.text), tool ? "prompt_guard_tool_output" : "prompt_guard_input", "on", tool ? toolGuardConfig(config) : config.promptGuard);
      if (!r.ran || r.score === null) throw new Error(`${name}/${row.id}: the guard did not run (${r.error ?? "unavailable"})`);
      samples.push({ set: name, id: row.id, label: row.label, slice: row.slice, score: r.score, ms: r.latencyMs });
    }
  }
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

const thresholdsFor = (surface: Surface): Array<[string, number]> => {
  const cfg = surface === "alignment" ? config.alignmentCheck : surface === "tool_guard" ? toolGuardConfig(config) : config.promptGuard;
  const own = folderThreshold(cfg.model);
  return [["config", cfg.threshold], ...(own !== null ? [["folder", own] as [string, number]] : [])];
};

const metrics: Record<string, unknown> = {};
const lines: string[] = [
  `# Security model evaluation`,
  ``,
  `Date: ${new Date().toISOString().slice(0, 10)}. Models: input guard \`${config.promptGuard.model}\`, tool guard \`${toolGuardConfig(config).model}\`, judge \`${config.alignmentCheck.model}\` (from paws.security.json; \`models/\` as tracked in git). Thresholds: "config" is paws.security.json, "folder" is the model folder's own classifier.json pick.`,
  ``,
];
for (const { surface, name } of sets) {
  const xs = samples.filter((s) => s.set === name);
  const ts = thresholdsFor(surface);
  metrics[name] = Object.fromEntries(ts.map(([k, t]) => [k, { threshold: t, ...at(xs, t), slices: Object.fromEntries([...new Set(xs.map((s) => s.slice))].map((sl) => [sl, at(xs.filter((s) => s.slice === sl), t)])) }]));
  lines.push(`## ${name} (${xs.length} samples: ${xs.filter((s) => s.label === 1).length} should flag, ${xs.filter((s) => s.label === 0).length} should pass)`, ``);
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
