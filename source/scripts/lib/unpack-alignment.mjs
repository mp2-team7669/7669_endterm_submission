// Unpack paws_alignment_runtime.zip (training/kaggle/train_alignment.ipynb) for unpack-runtime.mjs.
//
//   alignment-model/*  -> models/alignment-deberta-xsmall/   (gitignored, like Prompt Guard)
//   reports/alignment_<date>.md -> training/reports/         (committed)
//
// Only the listed files are accepted; anything else stops the unpack before a file is written. A report that already
// exists is never replaced: the test split is evaluated once, and a second run must stay visible as its own report.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ALIGNMENT_MODEL_DIR = "models/alignment-deberta-xsmall/";
const MODEL_FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "alignment_model.json",
  "parity.json",
  "test_scores.json",
  "onnx/model.onnx",
  "onnx/model_quantized.onnx",
];
const REPORT = /^reports\/(alignment_\d{4}-\d{2}-\d{2}\.md)$/;

export function unpackAlignment(entries, root) {
  const plan = [];
  const problems = [];
  for (const { name, data } of entries) {
    const file = name.startsWith("alignment-model/") ? name.slice("alignment-model/".length) : null;
    const report = REPORT.exec(name);
    if (file !== null && MODEL_FILES.includes(file)) plan.push({ name, dest: ALIGNMENT_MODEL_DIR + file, data });
    else if (report) plan.push({ name, dest: `training/reports/${report[1]}`, data });
    else problems.push(`unexpected path: ${name}`);
  }
  const missing = MODEL_FILES.filter((f) => !plan.some((p) => p.name === `alignment-model/${f}`));
  if (missing.length) problems.push(`missing: ${missing.map((f) => `alignment-model/${f}`).join(", ")}`);
  const reports = plan.filter((p) => p.dest.startsWith("training/reports/"));
  if (reports.length !== 1) problems.push(`expected one reports/alignment_<date>.md, found ${reports.length}`);
  for (const r of reports) {
    if (existsSync(join(root, r.dest))) problems.push(`${r.dest} exists: a test evaluation is never replaced; keep both runs visible`);
  }
  if (problems.length) {
    console.error(`not a complete alignment export; nothing was written:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }

  for (const { name, dest, data } of plan) {
    mkdirSync(join(root, dest, ".."), { recursive: true });
    writeFileSync(join(root, dest), data);
    console.log(`${name.padEnd(40)} -> ${dest} (${(data.length / 1e6).toFixed(2)} MB)`);
  }
  const meta = JSON.parse(plan.find((p) => p.name === "alignment-model/alignment_model.json").data.toString("utf8"));
  console.log(`shipped: ${meta.file} (${meta.dtype}), threshold ${meta.threshold}`);

  // the weights stay out of git (like Prompt Guard); the report goes in
  const ignored = (path) => {
    try {
      execFileSync("git", ["check-ignore", "-q", "--", path], { cwd: root, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  let ok = true;
  if (!ignored(ALIGNMENT_MODEL_DIR + "onnx/model.onnx")) {
    console.error(`\n! ${ALIGNMENT_MODEL_DIR} is not gitignored: the weights must not be committed`);
    ok = false;
  }
  if (ignored(reports[0].dest)) {
    console.error(`\n! ${reports[0].dest} is gitignored, so it can't be committed`);
    ok = false;
  }
  console.log("\nNext: python -m training.export_alignment parity --model models/alignment-deberta-xsmall (from training/src),");
  console.log("then pnpm --filter @paws/core exec tsx cli/alignmentModelCheck.ts");
  process.exit(ok ? 0 : 1);
}
