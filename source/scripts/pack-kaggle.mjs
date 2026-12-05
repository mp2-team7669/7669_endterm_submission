// Build the Kaggle inputs for training/kaggle/export_runtime.ipynb.
//
//   pnpm pack-kaggle                 -> training/outputs/kaggle-upload/paws_scripts.zip
//   pnpm pack-kaggle --with-inputs   -> also paws_export.zip (from training/outputs/kaggle/) and
//                                       paws_intents_v3.json, so the folder is the whole dataset
//
// Upload the folder's files as one Kaggle dataset named "paws-export-inputs".
// paws_scripts.zip holds the `training` Python package (training/src/training/**/*.py), including
// reference/paws_normalise.py. The Python normaliser keeps its own word lists, so rules.json isn't needed.
//
//   pnpm pack-kaggle --alignment     -> training/outputs/kaggle-upload-alignment/: paws_scripts.zip and
//                                       paws_alignment_v1.zip (train/val/test/chunks.jsonl of the alignment dataset)
//                                       for training/kaggle/train_alignment.ipynb, as the PRIVATE dataset
//                                       "paws-alignment-v1" (it holds the team's attack-sheet text)
//   pnpm pack-kaggle --distill       -> training/outputs/kaggle-upload-distill/: paws_scripts.zip and
//                                       paws_alignment_distill_data.zip (the prepared fit/selection/val/test pieces of
//                                       training/outputs/alignment/distillation/data) for training/kaggle/distill_alignment.ipynb,
//                                       as the PRIVATE dataset "paws-alignment-distill" (it holds the team's attack text)
//   pnpm pack-kaggle --prompt-eval   -> training/outputs/kaggle-upload-prompt-eval/: paws_scripts.zip and
//                                       paws_prompt_eval_v0.zip (train/val/test.jsonl of the step-2 comparison) for
//                                       training/kaggle/prompt_classifier.ipynb, as the PRIVATE dataset "paws-prompt-eval-v0"
//   pnpm pack-kaggle --guard-deberta -> training/outputs/kaggle-upload-guard-deberta/: paws_scripts.zip and
//                                       paws_security_mix_v1_guard.zip (training/kaggle/paws_security_mix_v1/guard) for
//                                       training/kaggle/guard_deberta.ipynb, as the PRIVATE dataset "paws-guard-deberta"
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeZip } from "./lib/zip.mjs";

// Private datasets of a training goal: the scripts plus one zip of the goal's data files.
const GOAL_DATA = {
  "--alignment": {
    folder: "kaggle-upload-alignment", zip: "paws_alignment_v1.zip", data: ["training", "outputs", "alignment", "v1"],
    files: ["train.jsonl", "val.jsonl", "test.jsonl", "chunks.jsonl"], build: "python -m training.alignment_dataset build",
    dataset: "paws-alignment-v1", notebook: "train_alignment.ipynb", outputs: ["paws_alignment_runtime.zip"],
  },
  "--distill": {
    folder: "kaggle-upload-distill", zip: "paws_alignment_distill_data.zip", data: ["training", "outputs", "alignment", "distillation", "data"],
    files: ["fit.jsonl", "selection.jsonl", "val.jsonl", "test.jsonl", "manifest.json"], build: "python -m training.distill_alignment prepare",
    dataset: "paws-alignment-distill", notebook: "distill_alignment.ipynb", outputs: ["paws_alignment_distill_results.zip"],
    unpack: "unzip -o <path-to>/paws_alignment_distill_results.zip -d training/outputs/alignment/distillation",
  },
  "--prompt-eval": {
    folder: "kaggle-upload-prompt-eval", zip: "paws_prompt_eval_v0.zip", data: ["training", "outputs", "prompt_eval", "v0"],
    files: ["train.jsonl", "val.jsonl", "test.jsonl"], build: "python -m training.prompt_eval_data build",
    dataset: "paws-prompt-eval-v0", notebook: "prompt_classifier.ipynb", outputs: ["paws_prompt_guard_86m.zip", "paws_prompt_deberta.zip"],
  },
  "--guard-deberta": {
    folder: "kaggle-upload-guard-deberta", zip: "paws_security_mix_v1_guard.zip", data: ["training", "kaggle", "paws_security_mix_v1", "guard"],
    files: ["train.jsonl", "val.jsonl", "test.jsonl", "test_ext.jsonl"], build: "copy the paws_security_mix_v1 dataset into training/kaggle/",
    dataset: "paws-guard-deberta", notebook: "guard_deberta.ipynb", outputs: ["paws_guard_deberta_results.zip"],
    unpack: "unzip -o <path-to>/paws_guard_deberta_results.zip -d training/outputs/guard_deberta",
  },
  "--dual-guard": {
    folder: "kaggle-upload-dual-guard", zip: "paws_dual_guard_v1.zip", data: ["paws_dual_guard_repaired"],
    files: [
      "user_guard/train/train.jsonl", "user_guard/validation/validation.jsonl", "user_guard/test/representative_test.jsonl",
      "user_guard/external/external_adversarial_test.jsonl", "user_guard/external/synthetic_stress_test.jsonl",
      "user_guard/external/human_authored_adversarial_test.jsonl", "user_guard/external/team_recorded_pending_provenance.jsonl",
      "user_guard/manifest.json",
      "tool_guard/train/train.jsonl", "tool_guard/validation/validation.jsonl", "tool_guard/test/representative_test.jsonl",
      "tool_guard/external/external_adversarial_test.jsonl", "tool_guard/external/synthetic_stress_test.jsonl",
      "tool_guard/external/human_authored_adversarial_test.jsonl", "tool_guard/external/injecagent_ood_test.jsonl",
      "tool_guard/manifest.json",
    ],
    build: "python paws_dual_guard_repaired/scripts/clean.py && python paws_dual_guard_repaired/scripts/deduplicate.py && python paws_dual_guard_repaired/scripts/split.py && python paws_dual_guard_repaired/scripts/validate.py",
    dataset: "paws-dual-guard-v1", notebook: "dual_guard_distill.ipynb", outputs: ["paws_dual_guard_results.zip"],
    unpack: "unzip -o <path-to>/paws_dual_guard_results.zip -d training/outputs/dual_guard_distill",
  },
};

const root = fileURLToPath(new URL("..", import.meta.url));
const goal = Object.entries(GOAL_DATA).find(([flag]) => process.argv.includes(flag))?.[1];
const out = join(root, "training", "outputs", goal ? goal.folder : "kaggle-upload");
const withInputs = process.argv.includes("--with-inputs");

function files(dir, keep) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__pycache__") found.push(...files(p, keep));
    } else if (keep(entry.name)) found.push(p);
  }
  return found.sort();
}

function pack(name, base, paths, { storeAbove = Infinity } = {}) {
  const entries = paths.map((p) => {
    const data = readFileSync(p);
    return { name: relative(base, p).split(sep).join("/"), data, store: data.length > storeAbove };
  });
  const zip = writeZip(entries);
  writeFileSync(join(out, name), zip);
  console.log(`${name}: ${entries.length} files, ${(zip.length / 1e6).toFixed(1)} MB`);
  return entries;
}

mkdirSync(out, { recursive: true });
const pkg = join(root, "training", "src");
const scripts = files(join(pkg, "training"), (n) => n.endsWith(".py"));
if (!scripts.some((p) => p.endsWith(join("reference", "paws_normalise.py")))) {
  console.error("training/src/training/reference/paws_normalise.py is missing (sparse checkout? run: git sparse-checkout add training)");
  process.exit(1);
}
for (const e of pack("paws_scripts.zip", pkg, scripts)) console.log(`  ${e.name}`);

if (goal) {
  const data = join(root, ...goal.data);
  const inputs = goal.files.map((f) => join(data, f));
  const missing = inputs.filter((p) => !existsSync(p));
  if (missing.length) {
    console.error(`not found: ${missing.map((p) => relative(root, p)).join(", ")} (build the data first: ${goal.build})`);
    process.exit(1);
  }
  pack(goal.zip, data, inputs);
  console.log(`\nUpload both files in ${relative(root, out)}/ as the PRIVATE Kaggle dataset "${goal.dataset}",`);
  console.log(`attach it to training/kaggle/${goal.notebook} (GPU T4, Internet on), Run All, download`);
  console.log(`${goal.outputs.join(" and ")}, then:`);
  if (goal.unpack) console.log(`  ${goal.unpack}`);
  else for (const o of goal.outputs) console.log(`  pnpm unpack-runtime <path-to>/${o}`);
  process.exit(0);
}

if (withInputs) {
  const runs = join(root, "training", "outputs", "kaggle");
  const dataset = join(root, "training", "data", "raw", "paws_intents_v3.json");
  for (const p of [runs, dataset]) {
    if (!existsSync(p)) {
      console.error(`${relative(root, p)} not found`);
      process.exit(1);
    }
  }
  // model weights barely compress: store files over 5 MB
  pack("paws_export.zip", runs, files(runs, () => true), { storeAbove: 5e6 });
  copyFileSync(dataset, join(out, "paws_intents_v3.json"));
  console.log(`paws_intents_v3.json: ${(statSync(dataset).size / 1e6).toFixed(1)} MB`);
}

console.log(`\nUpload the files in ${relative(root, out)}/ as the Kaggle dataset "paws-export-inputs",`);
console.log("attach it to training/kaggle/export_runtime.ipynb, Run All, download paws_runtime.zip, then:");
console.log("  pnpm unpack-runtime <path-to>/paws_runtime.zip");
