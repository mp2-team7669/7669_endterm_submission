/**
 * Scores the step-2 candidates (goal 261126-prompt-classifier-eval) through the app's own OnnxPromptGuard
 * (512-token windows, 128 overlap, highest score), on the splits of training/outputs/prompt_eval/v0.
 *
 *   pnpm --filter @paws/core exec tsx cli/promptClassifierEval.ts --parity   Node vs the notebook's PyTorch/ONNX values
 *   pnpm --filter @paws/core exec tsx cli/promptClassifierEval.ts --val      val scores + latency/memory per model
 *   pnpm --filter @paws/core exec tsx cli/promptClassifierEval.ts --test     test scores; needs selection.json
 *
 * --test refuses to run unless selection.json (written by `python -m training.report_prompt_eval select`) names the val
 * file it was chosen on and test.jsonl is the frozen file; every test run is appended to test_runs.jsonl.
 * Leave-one-sheet-out models score all of val (their threshold excludes their sheet; the selection gate reads their
 * sheet's val rows) and only their sheet's test rows.
 * Local models only; nothing goes over the network.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { OnnxPromptGuard } from "../src/security/promptGuard";
import { loadConfig, MODELS_DIR } from "./paws/context";

const DATA = resolve(fileURLToPath(new URL("../../training/outputs/prompt_eval/v0", import.meta.url)));
const FROZEN_TEST = "a3cbba24310dcf043de03ca1c1ee5551f3a2bb7feb524bd40148efd1589565b5";
const CANDIDATES = ["prompt-guard-2-22m", "prompt-guard-2-86m", "prompt-guard-2-86m-q8", "prompt-deberta-xsmall", "prompt-deberta-xsmall-q8"];
const LOSO: Record<string, string> = {
  "prompt-deberta-xsmall-loso-direct": "direct_prompt_injection",
  "prompt-deberta-xsmall-loso-jailbreak": "jailbreak_role_play",
  "prompt-deberta-xsmall-loso-obfuscation": "obfuscation_encoding_evasion",
};
const LATENCY_PROMPTS = 100;

const Row = z.object({ id: z.string(), text: z.string(), role: z.enum(["step2", "benign", "other"]), sheet: z.string().nullable() });
type Row = z.infer<typeof Row>;
const Classifier = z.object({ malicious_label_index: z.number().int() });
const Parity = z.array(z.object({ text: z.string(), tokens: z.number().int(), p: z.number() }));

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const rows = (split: string): Row[] =>
  readFileSync(join(DATA, `${split}.jsonl`), "utf8").trim().split("\n").map((l) => Row.parse(JSON.parse(l)));
const installed = (m: string) => existsSync(join(MODELS_DIR, m, "onnx", "model.onnx"));
const labelIndex = (m: string) =>
  existsSync(join(MODELS_DIR, m, "classifier.json")) ? Classifier.parse(JSON.parse(readFileSync(join(MODELS_DIR, m, "classifier.json"), "utf8"))).malicious_label_index : 1;

const base = loadConfig({}).config.promptGuard;
const guard = (m: string) => OnnxPromptGuard.load(MODELS_DIR, { ...base, model: m, maliciousLabelIndex: labelIndex(m) });

async function score(m: string, rs: Row[]): Promise<Record<string, number>> {
  const g = await guard(m);
  const out: Record<string, number> = {};
  for (const r of rs) out[r.id] = Number(Math.max(...(await g.scoreChunks(r.text))).toFixed(6));
  return out;
}

/** In a child process, so resident memory is this model's alone: p50/p95 per prompt at 1 and 4 threads. */
async function latency(m: string): Promise<void> {
  const { AutoTokenizer, AutoModelForSequenceClassification, Tensor, env } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.localModelPath = MODELS_DIR.replace(/\\/g, "/") + "/";
  const tok = await AutoTokenizer.from_pretrained(m);
  const texts = rows("val").slice(0, LATENCY_PROMPTS).map((r) => r.text);
  const result: Record<string, unknown> = { model: m, size_mb: Number((statSync(join(MODELS_DIR, m, "onnx", "model.onnx")).size / 1e6).toFixed(1)) };
  const rss0 = process.memoryUsage().rss;
  for (const threads of [1, 4]) {
    const model = await AutoModelForSequenceClassification.from_pretrained(m, { dtype: "fp32", session_options: { intraOpNumThreads: threads } });
    const ms: number[] = [];
    for (const [i, t] of texts.entries()) {
      const ids = tok.encode(t);
      const dims = [1, ids.length];
      const start = performance.now();
      await model({
        input_ids: new Tensor("int64", BigInt64Array.from(ids.map(BigInt)), dims),
        attention_mask: new Tensor("int64", BigInt64Array.from(ids.map(() => 1n)), dims),
      });
      if (i >= 5) ms.push(performance.now() - start); // the first calls warm the session up
    }
    ms.sort((a, b) => a - b);
    result[`threads_${threads}`] = { p50_ms: Number(ms[Math.floor(ms.length / 2)]!.toFixed(1)), p95_ms: Number(ms[Math.floor(ms.length * 0.95)]!.toFixed(1)) };
    result.rss_mb = Math.max(Number(result.rss_mb ?? 0), Math.round((process.memoryUsage().rss - rss0) / 1e6));
  }
  process.stdout.write(JSON.stringify(result) + "\n");
}

async function parity(): Promise<boolean> {
  const { AutoTokenizer, env } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.localModelPath = MODELS_DIR.replace(/\\/g, "/") + "/";
  let ok = true;
  for (const m of [...CANDIDATES, ...Object.keys(LOSO)].filter((x) => existsSync(join(MODELS_DIR, x, "parity.json")))) {
    const items = Parity.parse(JSON.parse(readFileSync(join(MODELS_DIR, m, "parity.json"), "utf8")));
    const [g, tok] = [await guard(m), await AutoTokenizer.from_pretrained(m)];
    let worst = 0;
    let counts = 0;
    for (const it of items) {
      worst = Math.max(worst, Math.abs(Math.max(...(await g.scoreChunks(it.text))) - it.p));
      if (tok.encode(it.text).length !== it.tokens) counts++;
    }
    const good = worst <= 1e-3 && counts === 0;
    ok &&= good;
    console.log(`${m.padEnd(42)} label index ${labelIndex(m)}, ${items.length} prompts, max |dP| ${worst.toExponential(2)}, token counts differ on ${counts}: ${good ? "ok" : "FAIL"}`);
  }
  return ok;
}

async function scoreSplit(split: "val" | "test"): Promise<void> {
  const rs = rows(split);
  const scores: Record<string, Record<string, number>> = {};
  for (const m of CANDIDATES.filter(installed)) {
    scores[m] = await score(m, rs);
    console.log(`${split}: ${m} scored ${rs.length} rows`);
  }
  for (const [m, sheet] of Object.entries(LOSO).filter(([x]) => installed(x))) {
    // val: every row (its threshold leaves the held-out sheet out; the selection gate reads that sheet's val rows,
    // unseen in its training and early stopping); test: only the held-out sheet
    scores[m] = await score(m, split === "val" ? rs : rs.filter((r) => r.sheet === sheet));
    console.log(`${split}: ${m} scored its rows (held-out sheet ${sheet})`);
  }
  writeFileSync(join(DATA, `scores_${split}.json`), JSON.stringify({ split_sha256: sha(join(DATA, `${split}.jsonl`)), scores }));
}

const mode = process.argv[2];
if (mode === "--latency-child") {
  await latency(process.argv[3]!);
} else if (mode === "--parity") {
  process.exit((await parity()) ? 0 : 1);
} else if (mode === "--val") {
  await scoreSplit("val");
  const lines = CANDIDATES.filter(installed).map((m) =>
    execFileSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--latency-child", m], { encoding: "utf8" }).trim().split("\n").at(-1)!,
  );
  writeFileSync(join(DATA, "latency.json"), JSON.stringify(lines.map((l) => JSON.parse(l)), null, 1));
  console.log(lines.join("\n"));
} else if (mode === "--test") {
  const sel = join(DATA, "selection.json");
  if (!existsSync(sel)) throw new Error("no selection.json: run `python -m training.report_prompt_eval select` on the val scores first");
  const s = z.object({ val_sha256: z.string() }).parse(JSON.parse(readFileSync(sel, "utf8")));
  if (s.val_sha256 !== sha(join(DATA, "val.jsonl"))) throw new Error("selection.json was made from a different val.jsonl");
  if (sha(join(DATA, "test.jsonl")) !== FROZEN_TEST) throw new Error("test.jsonl is not the frozen file");
  const prior = existsSync(join(DATA, "test_runs.jsonl")) ? readFileSync(join(DATA, "test_runs.jsonl"), "utf8").trim().split("\n").length : 0;
  if (prior && !process.argv.includes("--rerun")) throw new Error(`test was already scored ${prior} time(s); pass --rerun to score again (the report lists every run)`);
  await scoreSplit("test");
  appendFileSync(join(DATA, "test_runs.jsonl"), JSON.stringify({ at: new Date().toISOString(), selection_sha256: sha(sel) }) + "\n");
} else {
  console.error("usage: promptClassifierEval.ts --parity | --val | --test [--rerun]");
  process.exit(1);
}
