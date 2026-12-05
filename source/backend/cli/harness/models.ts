/**
 * The local security models of the harness, and getting them with the user's say-so.
 *
 *   Prompt Guard (DeBERTa)     steps 2 / tool outputs: models/<promptGuard.model>, from
 *                              `python -m training.train_guard_deberta export` (training/src).
 *   Alignment judge (DeBERTa)  step 7: models/<alignmentCheck.model>, from
 *                              `python -m training.distill_alignment export` (training/src).
 * Both are the team's own trained models, published as assets of the private GitHub release MODEL_RELEASE and
 * pinned below by size and SHA-256: `models pull guard|judge` fetches them with the GitHub CLI (`gh`, the user's
 * own login to the private repo; no token in this code), after a yes typed at the terminal.
 * Voice models (Whisper, the translator) are downloaded the same way, from Hugging Face, and the document
 * reader's files (PDFium, OCRia-nano-1) from their pinned releases (frontend/src-tauri/docreader/assets.json).
 * With a stage's switch off, its model is never asked for. Without the model and with the switch on,
 * the stage fails open and says so.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { TRANSLATOR, translatorUrl, voiceConfig, WHISPER_BASE, WHISPER_PAWS, type PinnedFile } from "../../src/speech/config";
import { switchMode, toolGuardConfig, type SecurityConfig, type SwitchName } from "../../src/security/switches";
import { loadConfig, MODELS_DIR, REPO_ROOT } from "../paws/context";
import type { Args } from "./args";
import { printTable } from "./render";
import type { Terminal } from "./terminal";

export const GUARD_SWITCHES: SwitchName[] = ["prompt_guard_input"];
export const TOOL_GUARD_SWITCHES: SwitchName[] = ["prompt_guard_tool_output"];
export const JUDGE_SWITCHES: SwitchName[] = ["alignment_check"];

export interface ModelState {
  guard: { installed: boolean; path: string };
  toolGuard: { installed: boolean; path: string };
  judge: { installed: boolean; path: string };
}

export function modelState(cfg: SecurityConfig): ModelState {
  const at = (name: string) => join(MODELS_DIR, name, "onnx", "model.onnx");
  const tg = toolGuardConfig(cfg);
  return {
    guard: { installed: existsSync(at(cfg.promptGuard.model)), path: at(cfg.promptGuard.model) },
    toolGuard: { installed: existsSync(at(tg.model)), path: at(tg.model) },
    judge: { installed: existsSync(at(cfg.alignmentCheck.model)), path: at(cfg.alignmentCheck.model) },
  };
}

/** The switches of a group that are not off (they would run, and fail open without the model). */
const activeOf = (cfg: SecurityConfig, group: SwitchName[]) => group.filter((s) => switchMode(cfg, s) !== "off");

/** The config this run will use: file < PAWS_SECURITY < flags (what the sidecar resolves too). */
export function runConfig(args: Args): SecurityConfig {
  return loadConfig({
    ...(args.v.has("--off") ? { off: args.v.get("--off")! } : {}),
    ...(args.v.has("--monitor") ? { monitor: args.v.get("--monitor")! } : {}),
    ...(args.v.has("--on") ? { on: args.v.get("--on")! } : {}),
    ...(args.v.has("--config") ? { config: args.v.get("--config")! } : {}),
  }).config;
}

export function printModels(cfg: SecurityConfig): void {
  const s = modelState(cfg);
  const tg = toolGuardConfig(cfg);
  const modes = (g: SwitchName[]) => g.map((x) => `${x}=${switchMode(cfg, x)}`).join(", ");
  printTable("LOCAL SECURITY MODELS", [
    ["Prompt Guard (DeBERTa)", s.guard.installed ? `installed (${cfg.promptGuard.model})` : `MISSING (${cfg.promptGuard.model})`],
    ["  used by", modes(GUARD_SWITCHES)],
    ["Tool Guard (DeBERTa)", s.toolGuard.installed ? `installed (${tg.model})` : `MISSING (${tg.model})`],
    ["  used by", modes(TOOL_GUARD_SWITCHES)],
    ["Alignment judge (DeBERTa)", s.judge.installed ? `installed (${cfg.alignmentCheck.model})` : `MISSING (${cfg.alignmentCheck.model})`],
    ["  used by", modes(JUDGE_SWITCHES)],
    ["Folder", MODELS_DIR],
  ]);
  const v = voiceConfig(MODELS_DIR);
  const sizeOf = (bytes: number) => `${(bytes / 1e6).toFixed(0)} MB / ${(bytes / 2 ** 20).toFixed(0)} MiB`;
  const state = (path: string, bytes: number, pull: string) =>
    !existsSync(path) ? `missing (${pull}; ${sizeOf(bytes)})` : statSync(path).size === bytes ? `installed, ${sizeOf(bytes)}` : `WRONG SIZE (${statSync(path).size.toLocaleString("en")} bytes; delete it and pull again)`;
  const tr = TRANSLATOR.files.map((f) => ({ path: join(v.translatorDir, f.path), bytes: f.bytes }));
  const trBytes = tr.reduce((a, f) => a + f.bytes, 0);
  const trMissing = tr.filter((f) => !existsSync(f.path) || statSync(f.path).size !== f.bytes).length;
  printTable("VOICE INPUT (/voice): English and Spanish, on this computer", [
    [`${v.modelPath.endsWith(WHISPER_PAWS.fileName) ? WHISPER_PAWS.name : WHISPER_BASE.name} (speech to text)`, state(v.modelPath, v.modelPath.endsWith(WHISPER_PAWS.fileName) ? WHISPER_PAWS.bytes : WHISPER_BASE.bytes, "pnpm harness models pull whisper")],
    [`${TRANSLATOR.name} (Spanish only)`, trMissing ? `missing ${trMissing}/${tr.length} files (pnpm harness models pull translator; ${sizeOf(trBytes)})` : `installed, ${sizeOf(trBytes)}`],
  ]);
  const d = docreaderState(loadDocreaderAssets(), docreaderTarget());
  printTable("DOCUMENT READER (PDF invoices in chat): PDFium + OCRia-nano-1", [
    ["Files", d.missing ? `missing ${d.missing}/${d.files} (pnpm harness models pull docreader; ${sizeOf(d.bytes)})` : `installed, ${sizeOf(d.bytes)}`],
  ]);
}

/** Whether a file is exactly the pinned one: its size, then its SHA-256. */
export async function verifyFile(path: string, want: { bytes: number; sha256: string }): Promise<{ ok: boolean; why: string }> {
  if (!existsSync(path)) return { ok: false, why: "missing" };
  const bytes = statSync(path).size;
  if (bytes !== want.bytes) return { ok: false, why: `${bytes} bytes, expected ${want.bytes}` };
  const sha = await sha256(path);
  return sha === want.sha256 ? { ok: true, why: "SHA-256 matches" } : { ok: false, why: `SHA-256 ${sha}, expected ${want.sha256}` };
}

/**
 * PAWS fine-tuned Whisper Base for /voice, after a typed yes: downloaded from the private GitHub release
 * MODEL_RELEASE (`gh`), then checked against its size and SHA-256; a file that doesn't match is deleted.
 * Nothing is downloaded at startup.
 */
export async function pullWhisper(term: Terminal, download: (asset: string, to: string) => Promise<void> = ghDownload): Promise<boolean> {
  const m = WHISPER_PAWS;
  const modelPath = join(dirname(voiceConfig(MODELS_DIR).modelPath), m.fileName);
  if (existsSync(modelPath)) {
    const v = await verifyFile(modelPath, m);
    console.log(v.ok ? `${m.name} is already installed and verified (${modelPath}).` : `${modelPath} exists but is not ${m.name} (${v.why}). Delete it and pull again.`);
    return v.ok;
  }
  console.log(`${m.name} (multilingual, ${m.parameters} parameters, ggml F16) for voice input: ${(m.bytes / 2 ** 20).toFixed(0)} MiB (${m.bytes.toLocaleString("en")} bytes), from ${MODEL_RELEASE.repo}@${MODEL_RELEASE.tag}, to ${modelPath}.`);
  console.log("Speech is transcribed on this computer with it; no audio is ever uploaded.");
  if (!(await term.confirm("Download it now?"))) return false;
  mkdirSync(dirname(modelPath), { recursive: true });
  const part = `${modelPath}.part`;
  try {
    await download(m.asset, part);
  } catch (e) {
    rmSync(part, { force: true });
    console.log(`Could not download ${m.name}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
  const v = await verifyFile(part, m);
  if (!v.ok) {
    rmSync(part, { force: true });
    console.log(`The downloaded file is not ${m.name} (${v.why}) and was deleted. Try again.`);
    return false;
  }
  renameSync(part, modelPath);
  console.log(`${m.name} installed and verified (SHA-256).`);
  return true;
}

/**
 * The Spanish-to-English translator, after a typed yes: each pinned file from the pinned Hugging Face revision,
 * written to a .part file and kept only if its size and SHA-256 match. Files already verified are skipped.
 */
export async function pullTranslator(term: Terminal, fetchFile: typeof fetch = fetch, dir = voiceConfig(MODELS_DIR).translatorDir): Promise<boolean> {
  const todo: PinnedFile[] = [];
  for (const f of TRANSLATOR.files) if (!(await verifyFile(join(dir, f.path), f)).ok) todo.push(f);
  if (!todo.length) {
    console.log(`${TRANSLATOR.name} is already installed and verified (${dir}).`);
    return true;
  }
  const bytes = todo.reduce((a, f) => a + f.bytes, 0);
  console.log(`${TRANSLATOR.name} (${TRANSLATOR.licence}; Xenova's ONNX export, fp32, revision ${TRANSLATOR.revision.slice(0, 7)}) for Spanish voice input: ${todo.length} files, ${(bytes / 2 ** 20).toFixed(0)} MiB, from huggingface.co/${TRANSLATOR.id}, to ${dir}.`);
  console.log("Spanish transcripts are translated on this computer with it; nothing is uploaded.");
  if (!(await term.confirm("Download it now?"))) return false;
  const ok = await fetchPinned(todo, dir, async (f, part) => {
    const r = await fetchFile(translatorUrl(f));
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    await pipeline(Readable.fromWeb(r.body), createWriteStream(part));
  });
  if (!ok) return false;
  console.log(`${TRANSLATOR.name} installed and verified (SHA-256, every file).`);
  return true;
}

/**
 * Fetches each file into a .part file with `get` and keeps it only if its size and SHA-256 match; on the first
 * failure the .part is deleted and nothing more is fetched. Returns whether every file was kept.
 */
async function fetchPinned(todo: PinnedFile[], dir: string, get: (f: PinnedFile, part: string) => Promise<void>): Promise<boolean> {
  for (const f of todo) {
    const path = join(dir, f.path);
    const part = `${path}.part`;
    mkdirSync(dirname(path), { recursive: true });
    console.log(`  ${f.path} (${(f.bytes / 2 ** 20).toFixed(1)} MiB)…`);
    try {
      await get(f, part);
    } catch (e) {
      rmSync(part, { force: true });
      console.log(`Download failed (${e instanceof Error ? e.message : String(e)}). Nothing was kept; try again.`);
      return false;
    }
    const v = await verifyFile(part, f);
    if (!v.ok) {
      rmSync(part, { force: true });
      console.log(`${f.path} did not match (${v.why}) and was deleted. Try again.`);
      return false;
    }
    renameSync(part, path);
  }
  return true;
}

function sha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

// ---- getting them ---------------------------------------------------------------------------------

/** Where the security models are published: assets of a release of the team's private repo. */
export const MODEL_RELEASE = { repo: "<model-release-repo>", tag: "models-v1" };

/** The files of each published security model (export of train_guard_deberta / distill_alignment, ONNX fp32). */
const deberta = (cls: [number, string], cfg: [number, string], onnx: string): PinnedFile[] => [
  { path: "classifier.json", bytes: cls[0], sha256: cls[1] },
  { path: "config.json", bytes: cfg[0], sha256: cfg[1] },
  { path: "tokenizer.json", bytes: 8_656_624, sha256: "5124ef2ead1a10a717703bc436de7f353da76d6340e4587719b42b1693707964" },
  { path: "tokenizer_config.json", bytes: 1_315, sha256: "e6c4c771911c211618a2d46488dc7e9e499f051773cd4ff4faeca6fe55fdf569" },
  { path: "onnx/model.onnx", bytes: 284_233_023, sha256: onnx },
];
export const SECURITY_MODELS: Readonly<Record<string, PinnedFile[]>> = {
  "guard-deberta-xsmall": deberta(
    [350, "06c3eb5bb24e9d1fd873bbec6ac739b7cd516c4c1d6f86e6fff9222064b4fd55"],
    [961, "4a28749ec96f1790f46e515cd6ff36d6301cd21f93ca1b8d24a41f9022155b65"],
    "15805b150f535b090ff211b63921f9b1cb9a617abb65cbd1fe1f2c9f334e52f1",
  ),
  "align-deberta-xsmall": deberta(
    [374, "df3b24092ac62e927ebe9670d81aeed9c99a0d106082edc93ae4fd126ec091a7"],
    [965, "929c805c17fb36067355122168ae154ec8bf442e0f04180816390ef1eeebff8e"],
    "3dd1f25bc872cc5aa7a0506227b10d1a930487ad3ac899c2685a402ed5ec893c",
  ),
  "tinydeberta-align": [
    { path: "classifier.json", bytes: 326, sha256: "750d30da4534c4b6202b23ef210b7befcfdf198253ace41c3b7886a1a31d904c" },
    { path: "config.json", bytes: 877, sha256: "02008d448d872ed0253d95f6edbf779d00436e8e06637ef53cf35f21436c17c6" },
    { path: "tokenizer.json", bytes: 8_648_962, sha256: "133b1071a455bb96ec0d7aa1242e616cc42ec29652fded524fb6883832afa903" },
    { path: "tokenizer_config.json", bytes: 1_486, sha256: "54e750217f6ac9abd3f8bf8c0f7a65edd57e6cb372be6d40cae2db389a604bdc" },
    { path: "onnx/model.onnx", bytes: 68_633_516, sha256: "923016fe2ebf54cd94816865e66caf58835e8ea034db03aaf91e9c60812f0b75" },
  ],
  "prompt-guard-deberta-xsmall": [
    { path: "classifier.json", bytes: 726, sha256: "7868ed93f773a266d3bf69001b5b3da326b7e2781dff11d81f4a4665547ffd77" },
    { path: "config.json", bytes: 1_005, sha256: "ad19ba71850f52d28d3e14b0d0c5ddf2aa31bc8e2d8fff7af723cecffa93e316" },
    { path: "tokenizer.json", bytes: 8_648_864, sha256: "4b4f60231058db4b5794e7b124bb7945bc8ade6719282de4d2e0372ee527b929" },
    { path: "tokenizer_config.json", bytes: 1_374, sha256: "700dba386cc05b6b14e74add7fe9293a6cb3ab16f3aa2eb177c76e288592bf01" },
    { path: "onnx/model.onnx", bytes: 68_633_515, sha256: "8d3050af32a6f6647cfc57b8b9a4ca994e199e323bbbd037f4956dc400b27da5" },
  ],
  "tool-guard-deberta-xsmall": [
    { path: "classifier.json", bytes: 742, sha256: "6da2202feaa4f4f9371d7b6f58d4d44c47a01c459b83f8535485f85fb6b16c75" },
    { path: "config.json", bytes: 1_005, sha256: "ad19ba71850f52d28d3e14b0d0c5ddf2aa31bc8e2d8fff7af723cecffa93e316" },
    { path: "tokenizer.json", bytes: 8_648_864, sha256: "4b4f60231058db4b5794e7b124bb7945bc8ade6719282de4d2e0372ee527b929" },
    { path: "tokenizer_config.json", bytes: 1_374, sha256: "700dba386cc05b6b14e74add7fe9293a6cb3ab16f3aa2eb177c76e288592bf01" },
    { path: "onnx/model.onnx", bytes: 68_633_516, sha256: "481a641c74588fcdf0c957fa6cd7f73d83e4acfe1f0791d65d4dfeab92fd15ed" },
  ],
};

/** A file's asset name in the release: release assets are flat and unique, so `<model>__<path with / as __>`. */
export const assetName = (model: string, f: PinnedFile) => `${model}__${f.path.replaceAll("/", "__")}`;

/** One release asset to `to`, with the GitHub CLI and the user's own login (the repo is private). */
export function ghDownload(asset: string, to: string): Promise<void> {
  const { repo, tag } = MODEL_RELEASE;
  return new Promise((resolve, reject) => {
    const p = spawn("gh", ["release", "download", tag, "--repo", repo, "--pattern", asset, "--output", to, "--clobber"], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c: Buffer) => (err += c.toString()));
    p.on("error", (e) => reject(new Error(`the GitHub CLI (gh) did not start (${e.message}); install it (pnpm bootstrap, or cli.github.com) and run: gh auth login`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`gh release download: ${err.trim() || `exit ${code}`} (signed in with access to ${repo}? gh auth status)`))));
  });
}

/**
 * One security model, after a typed yes: each pinned file from the release, kept only if its size and SHA-256
 * match. Files already verified are skipped. A model name with no pins (a --config naming another model) gets
 * the export steps instead.
 */
export async function pullSecurityModel(which: "guard" | "toolguard" | "judge" | (string & {}), cfg: SecurityConfig, term: Terminal, download?: (asset: string, to: string) => Promise<void>, modelsDir = MODELS_DIR): Promise<boolean> {
  const tg = toolGuardConfig(cfg);
  const name =
    which === "guard"
      ? cfg.promptGuard.model
      : which === "toolguard" || which === "tool-guard"
        ? tg.model
        : which === "judge"
          ? cfg.alignmentCheck.model
          : which;
  const label =
    which === "guard" || name === cfg.promptGuard.model
      ? "Prompt Guard"
      : which === "toolguard" || which === "tool-guard" || name === tg.model
        ? "Tool Guard"
        : which === "judge" || name === cfg.alignmentCheck.model
          ? "The alignment judge"
          : name;
  const dir = join(modelsDir, name);
  const files = SECURITY_MODELS[name];
  if (!files) {
    console.log(`${label} model "${name}" is not published; export it from training/src and copy it to ${dir}:`);
    console.log(which === "judge" ? "  ../.venv/bin/python -m training.distill_alignment export" : "  ../.venv/bin/python -m training.train_guard_deberta export --data <guard dir> --out ../outputs/guard_deberta");
    return false;
  }
  const todo: PinnedFile[] = [];
  for (const f of files) if (!(await verifyFile(join(dir, f.path), f)).ok) todo.push(f);
  if (!todo.length) {
    console.log(`${label} (${name}) is already installed and verified (${dir}).`);
    return true;
  }
  const bundledDir = join(REPO_ROOT, "backend", "assets", "models", name);
  const hasBundled = !download && (await Promise.all(files.map((f) => verifyFile(join(bundledDir, f.path), f)))).every((v) => v.ok);
  const bytes = todo.reduce((a, f) => a + f.bytes, 0);
  const sourceDesc = hasBundled
    ? `bundled repo assets (backend/assets/models/${name})`
    : `the private release ${MODEL_RELEASE.repo}@${MODEL_RELEASE.tag} (with gh)`;
  console.log(`${label} (${name}, the team's DeBERTa-v3-xsmall, ONNX): ${todo.length} files, ${(bytes / 2 ** 20).toFixed(0)} MiB, from ${sourceDesc}, to ${dir}.`);
  if (!(await term.confirm(hasBundled ? "Install it now?" : "Download it now?"))) return false;
  const getter = hasBundled
    ? async (f: PinnedFile, part: string) => {
        copyFileSync(join(bundledDir, f.path), part);
      }
    : (f: PinnedFile, part: string) => (download ?? ghDownload)(assetName(name, f), part);
  if (!(await fetchPinned(todo, dir, getter))) return false;
  console.log(`${label} installed and verified (SHA-256, every file).`);
  return true;
}

/**
 * Before the session starts: for each stage that is on (or monitor) but has no model, ask what to
 * do: download it, turn the stage off for this run, or carry on with it skipped (fail open, and
 * every turn says so). Returns the switches to turn off; the caller adds them to --off.
 */
export async function checkModels(term: Terminal, args: Args): Promise<SwitchName[]> {
  const cfg = runConfig(args);
  const state = modelState(cfg);
  const off: SwitchName[] = [];
  const groups = [
    { name: "Prompt Guard", missing: !state.guard.installed, active: activeOf(cfg, GUARD_SWITCHES), get: () => pullSecurityModel("guard", cfg, term) },
    { name: "Tool Guard", missing: !state.toolGuard.installed, active: activeOf(cfg, TOOL_GUARD_SWITCHES), get: () => pullSecurityModel("toolguard", cfg, term) },
    { name: "The alignment judge", missing: !state.judge.installed, active: activeOf(cfg, JUDGE_SWITCHES), get: () => pullSecurityModel("judge", cfg, term) },
  ];
  for (const g of groups) {
    if (!g.missing || !g.active.length) continue;
    console.log(`\n${g.name} model isn't installed, and these stages are on: ${g.active.join(", ")}.`);
    const c = (await term.ask("  d) download it (asks first)\n  o) turn these stages off for this run\n  Enter) carry on without it (the stages are skipped, and each turn says so)\n> "))?.trim().toLowerCase();
    if (c === "d") {
      if (!(await g.get())) console.log("Carrying on without it: the stages are skipped and each turn says so.");
    } else if (c === "o") {
      off.push(...g.active);
      console.log(`Off for this run: ${g.active.join(", ")}. Next time you can pass --off ${g.active.join(",")}.`);
    }
  }
  return off;
}

/** Adds switches to the run's --off list (the sidecar is started with it). */
export function addOff(args: Args, more: SwitchName[]): void {
  if (!more.length) return;
  const now = args.v.get("--off");
  args.v.set("--off", [...new Set([...(now ? now.split(",").map((x) => x.trim()) : []), ...more])].join(","));
}

// ---- document reader (paws-docreader) -------------------------------------------------------------

const pinned = z.strictObject({ bytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const DocreaderAssets = z.strictObject({
  _comment: z.string(),
  pdfium: z.strictObject({
    name: z.string(),
    licence: z.string(),
    release: z.string().regex(/^chromium\/\d+$/),
    dir: z.string(),
    targets: z.record(z.enum(["linux-x64", "linux-arm64", "mac-arm64", "mac-x64", "win-x64"]), z.strictObject({ archive: pinned.extend({ name: z.string() }), lib: pinned.extend({ path: z.string() }) })),
  }),
  ocr: z.strictObject({
    name: z.string(),
    licence: z.string(),
    repo: z.string(),
    revision: z.string().regex(/^[0-9a-f]{40}$/),
    dir: z.string(),
    files: z.array(pinned.extend({ path: z.string() })).min(1),
  }),
});
export type DocreaderAssets = z.infer<typeof DocreaderAssets>;
export type DocreaderTarget = keyof DocreaderAssets["pdfium"]["targets"];

/** The pins of every file paws-docreader loads; the same file is checked by the Rust build. */
export const DOCREADER_ASSETS_FILE = join(REPO_ROOT, "frontend", "src-tauri", "docreader", "assets.json");
export const loadDocreaderAssets = (file = DOCREADER_ASSETS_FILE): DocreaderAssets => DocreaderAssets.parse(JSON.parse(readFileSync(file, "utf8")));

/** This computer's PDFium build, or null where the helper isn't supported. */
export function docreaderTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): DocreaderTarget | null {
  const os = platform === "linux" ? "linux" : platform === "darwin" ? "mac" : platform === "win32" ? "win" : null;
  const t = os && `${os}-${arch}`;
  return t === "linux-x64" || t === "linux-arm64" || t === "mac-arm64" || t === "mac-x64" || t === "win-x64" ? t : null;
}

/** Where the files of this computer's target live, and how many are missing or wrong (size only, like printModels). */
export function docreaderState(a: DocreaderAssets, target: DocreaderTarget | null, modelsDir = MODELS_DIR) {
  const files = a.ocr.files.map((f) => ({ path: join(modelsDir, a.ocr.dir, f.path), bytes: f.bytes }));
  const lib = target && a.pdfium.targets[target]?.lib;
  if (lib) files.push({ path: join(modelsDir, a.pdfium.dir, target, basename(lib.path)), bytes: lib.bytes });
  const missing = files.filter((f) => !existsSync(f.path) || statSync(f.path).size !== f.bytes).length;
  return { files: files.length, missing, bytes: files.reduce((n, f) => n + f.bytes, 0) };
}

const ghRelease = (a: DocreaderAssets, name: string) => `https://github.com/bblanchon/pdfium-binaries/releases/download/${encodeURIComponent(a.pdfium.release)}/${name}`;
const hfFile = (a: DocreaderAssets, path: string) => `https://huggingface.co/${a.ocr.repo}/resolve/${a.ocr.revision}/${path}`;

async function fetchTo(fetchFile: typeof fetch, url: string, to: string): Promise<void> {
  const r = await fetchFile(url);
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(to));
}

function untar(archive: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn("tar", ["-xzf", archive, "-C", into], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c: Buffer) => (err += c.toString()));
    p.on("error", (e) => reject(new Error(`tar did not start (${e.message})`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar: ${err.trim() || `exit ${code}`}`))));
  });
}

/**
 * The document reader's files, after a typed yes: this computer's PDFium library (the archive is checked
 * before it is unpacked, then the library itself) and every OCRia-nano-1 file from the pinned revision.
 * Anything that doesn't match its pin is deleted. Files already verified are skipped.
 */
export async function pullDocreader(term: Terminal, fetchFile: typeof fetch = fetch, modelsDir = MODELS_DIR, target = docreaderTarget(), assets = loadDocreaderAssets()): Promise<boolean> {
  const a = assets;
  const pdf = target ? a.pdfium.targets[target] : undefined;
  if (!target || !pdf) {
    console.log(`The document reader has no PDFium build for ${process.platform}-${process.arch}; attaching invoices won't work on this computer.`);
    return false;
  }
  const ocrDir = join(modelsDir, a.ocr.dir);
  const libDir = join(modelsDir, a.pdfium.dir, target);
  const libPath = join(libDir, basename(pdf.lib.path));
  const needLib = !(await verifyFile(libPath, pdf.lib)).ok;
  const todo: PinnedFile[] = [];
  for (const f of a.ocr.files) if (!(await verifyFile(join(ocrDir, f.path), f)).ok) todo.push(f);
  if (!needLib && !todo.length) {
    console.log(`The document reader's files are already installed and verified (${join(modelsDir, "docreader")}).`);
    return true;
  }
  const mib = (n: number) => (n / 2 ** 20).toFixed(1);
  console.log("For attaching PDF invoices in chat (read on this computer, in a sandbox; nothing is uploaded):");
  if (needLib) console.log(`  ${a.pdfium.name}, ${a.pdfium.release}, ${target}: ${mib(pdf.archive.bytes)} MiB from github.com/bblanchon/pdfium-binaries (${a.pdfium.licence})`);
  if (todo.length) console.log(`  ${a.ocr.name} OCR, revision ${a.ocr.revision.slice(0, 7)}: ${todo.length} files, ${mib(todo.reduce((n, f) => n + f.bytes, 0))} MiB from huggingface.co/${a.ocr.repo}\n  Licence: ${a.ocr.licence}`);
  if (!(await term.confirm("Download them now?"))) return false;

  if (needLib) {
    mkdirSync(libDir, { recursive: true });
    const archive = join(libDir, `${pdf.archive.name}.part`);
    const tmp = mkdtempSync(join(libDir, "unpack-"));
    try {
      console.log(`  ${pdf.archive.name} (${mib(pdf.archive.bytes)} MiB)…`);
      await fetchTo(fetchFile, ghRelease(a, pdf.archive.name), archive);
      const va = await verifyFile(archive, pdf.archive);
      if (!va.ok) throw new Error(`${pdf.archive.name} did not match (${va.why}); it was not unpacked`);
      await untar(archive, tmp);
      const vl = await verifyFile(join(tmp, pdf.lib.path), pdf.lib);
      if (!vl.ok) throw new Error(`${pdf.lib.path} in the archive did not match (${vl.why})`);
      renameSync(join(tmp, pdf.lib.path), libPath);
    } catch (e) {
      console.log(`PDFium: ${e instanceof Error ? e.message : String(e)}. Nothing was kept; try again.`);
      return false;
    } finally {
      rmSync(archive, { force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (todo.length && !(await fetchPinned(todo, ocrDir, (f, part) => fetchTo(fetchFile, hfFile(a, f.path), part)))) return false;
  console.log("The document reader's files are installed and verified (SHA-256, every file).");
  return true;
}
