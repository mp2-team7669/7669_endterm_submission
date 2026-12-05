// Unpack the Kaggle export (paws_runtime.zip from training/kaggle/export_runtime.ipynb) into the repo.
//
//   pnpm unpack-runtime <path-to-zip>
//
//   export/*    -> backend/assets/models/ and backend/assets/config/ (see lib/runtime-assets.mjs)
//   fixtures/*  -> backend/tests/parity/fixtures/
//   reports/*   -> training/reports/
//
// paws_alignment_runtime.zip (training/kaggle/train_alignment.ipynb) is recognised by its alignment-model/ folder
// and unpacked by lib/unpack-alignment.mjs instead.
//
// Only those paths are accepted; anything else in the zip stops the unpack before a file is written.
// It checks that the parity fixture was made from exactly these export files, and afterwards that
// no unpacked file is git-ignored and that encoder.onnx will go through Git LFS.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_ASSETS } from "./lib/runtime-assets.mjs";
import { unpackAlignment } from "./lib/unpack-alignment.mjs";
import { unpackPromptModels } from "./lib/unpack-prompt-models.mjs";
import { readZip } from "./lib/zip.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const zipPath = process.argv[2];
if (!zipPath) {
  console.error("usage: pnpm unpack-runtime <path-to-paws_runtime.zip>");
  process.exit(1);
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const destinations = {
  fixtures: { dir: "backend/tests/parity/fixtures/", ext: ".json" },
  reports: { dir: "training/reports/", ext: ".md" },
};

const entries = readZip(readFileSync(zipPath));
// paws_alignment_runtime.zip (training/kaggle/train_alignment.ipynb) has its own layout and checks
if (entries.some((e) => e.name.startsWith("alignment-model/"))) unpackAlignment(entries, root);
// paws_prompt_guard_86m.zip / paws_prompt_deberta.zip (training/kaggle/prompt_classifier.ipynb)
if (entries.some((e) => e.name.startsWith("prompt-models/"))) unpackPromptModels(entries, root);

const plan = [];
const problems = [];
for (const { name, data } of entries) {
  const [top, file, ...rest] = name.split("/");
  if (rest.length || !file || !SAFE_NAME.test(file)) {
    problems.push(`unexpected path: ${name}`);
  } else if (top === "export") {
    if (RUNTIME_ASSETS[file]) plan.push({ name, dest: RUNTIME_ASSETS[file] + file, data });
    else problems.push(`unknown export file: ${name}`);
  } else if (destinations[top] && file.endsWith(destinations[top].ext)) {
    plan.push({ name, dest: destinations[top].dir + file, data });
  } else {
    problems.push(`unexpected path: ${name}`);
  }
}
const missing = Object.keys(RUNTIME_ASSETS).filter((f) => !plan.some((p) => p.name === `export/${f}`));
if (!plan.some((p) => p.name === "fixtures/intent_parity.json")) missing.push("fixtures/intent_parity.json");
if (missing.length) problems.push(`missing: ${missing.join(", ")}`);
if (problems.length) {
  console.error(`${zipPath} is not a complete runtime export; nothing was written:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}

// the fixture must describe exactly these files
const fixture = JSON.parse(plan.find((p) => p.name === "fixtures/intent_parity.json").data.toString("utf8"));
for (const [file, sha] of Object.entries(fixture.assets_sha256 ?? {})) {
  const entry = plan.find((p) => p.name === `export/${file}`);
  const got = entry && createHash("sha256").update(entry.data).digest("hex");
  if (got !== sha) {
    console.error(`intent_parity.json was made from a different ${file}; re-run the notebook. Nothing was written.`);
    process.exit(1);
  }
}

for (const { name, dest, data } of plan) {
  mkdirSync(join(root, dest, ".."), { recursive: true });
  writeFileSync(join(root, dest), data);
  console.log(`${name.padEnd(32)} -> ${dest} (${(data.length / 1e6).toFixed(2)} MB)`);
}
console.log(`model version: ${fixture.model_version}`);

// Git LFS: encoder.onnx must be stored as an LFS pointer, not as a 20–90 MB blob
const onnx = RUNTIME_ASSETS["encoder.onnx"] + "encoder.onnx";
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let ok = true;
try {
  const attr = git("check-attr", "filter", "--", onnx);
  if (!attr.endsWith("filter: lfs")) {
    console.error(`\n! ${onnx} is not covered by an LFS rule (${attr}). Check .gitattributes (*.onnx filter=lfs).`);
    ok = false;
  }
} catch (e) {
  console.error(`\n! could not run git check-attr: ${e.message}`);
  ok = false;
}
// every unpacked file must be committable: an ignore rule would silently leave it out of the repo
let ignored = "";
try {
  ignored = git("check-ignore", "--", ...plan.map((p) => p.dest));
} catch {
  // exit 1 = nothing is ignored
}
if (ignored) {
  console.error(`\n! ignored by .gitignore, so they can't be committed:\n  ${ignored.split("\n").join("\n  ")}`);
  ok = false;
}
try {
  git("lfs", "version");
} catch {
  console.error("\n! Git LFS is not installed. Install it and run `git lfs install` before committing encoder.onnx.");
  ok = false;
}
if (ok) console.log(`\n${onnx} will be committed through Git LFS.`);
process.exit(ok ? 0 : 1);
