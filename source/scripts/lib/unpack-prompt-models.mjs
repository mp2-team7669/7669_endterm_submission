// Unpack paws_prompt_guard_86m.zip / paws_prompt_deberta.zip (training/kaggle/prompt_classifier.ipynb) for
// unpack-runtime.mjs: prompt-models/<model>/<file> -> models/<model>/<file> (gitignored, like Prompt Guard 22M), and
// prompt-models/train-logs/*.json -> training/outputs/prompt_eval/v0/train-logs/ (gitignored).
// Only the listed models and files are accepted; anything else stops the unpack before a file is written.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MODELS = new Set([
  "prompt-guard-2-86m",
  "prompt-guard-2-86m-q8",
  "prompt-deberta-xsmall",
  "prompt-deberta-xsmall-q8",
  "prompt-deberta-xsmall-loso-direct",
  "prompt-deberta-xsmall-loso-jailbreak",
  "prompt-deberta-xsmall-loso-obfuscation",
]);
const FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "classifier.json", "parity.json", "onnx/model.onnx"];
const LOG = /^prompt-models\/train-logs\/(train-[a-z]+\.json)$/;

export function unpackPromptModels(entries, root) {
  const plan = [];
  const problems = [];
  for (const { name, data } of entries) {
    const [top, model, ...rest] = name.split("/");
    const file = rest.join("/");
    const log = LOG.exec(name);
    if (log) plan.push({ name, dest: `training/outputs/prompt_eval/v0/train-logs/${log[1]}`, data });
    else if (top === "prompt-models" && MODELS.has(model) && FILES.includes(file)) plan.push({ name, dest: `models/${model}/${file}`, data });
    else problems.push(`unexpected path: ${name}`);
  }
  const models = new Set(plan.filter((p) => p.dest.startsWith("models/")).map((p) => p.dest.split("/")[1]));
  for (const m of models) {
    const missing = FILES.filter((f) => !plan.some((p) => p.dest === `models/${m}/${f}`));
    if (missing.length) problems.push(`${m}: missing ${missing.join(", ")}`);
  }
  if (!models.size) problems.push("no models in the archive");
  if (problems.length) {
    console.error(`not a complete prompt-model export; nothing was written:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  for (const { name, dest, data } of plan) {
    mkdirSync(join(root, dest, ".."), { recursive: true });
    writeFileSync(join(root, dest), data);
    console.log(`${name.padEnd(60)} -> ${dest} (${(data.length / 1e6).toFixed(2)} MB)`);
  }
  let ok = true;
  for (const m of models) {
    try {
      execFileSync("git", ["check-ignore", "-q", "--", `models/${m}/onnx/model.onnx`], { cwd: root, stdio: "ignore" });
    } catch {
      console.error(`\n! models/${m}/ is not gitignored: the weights must not be committed`);
      ok = false;
    }
  }
  console.log(`\n${models.size} model(s) installed. Next: pnpm --filter @paws/core exec tsx cli/promptClassifierEval.ts --parity`);
  process.exit(ok ? 0 : 1);
}
