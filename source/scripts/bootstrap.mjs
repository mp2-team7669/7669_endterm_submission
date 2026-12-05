#!/usr/bin/env node
// Entry point for `pnpm bootstrap`. Picks the right setup script for the OS:
//   Windows        -> scripts/bootstrap.ps1 (PowerShell)
//   Linux / macOS  -> scripts/bootstrap.sh  (bash)
// then fills the one gap they leave: whisper.cpp on Linux and Windows ARM64 (below).
//
// Options are the same everywhere: --app-only, --skip-system, --skip-python, --yes
// Uses only Node built-ins, so it runs before any dependency is installed.
//
// Voice input (Whisper): the chat's microphone and `/voice` in pnpm harness transcribe locally with whisper.cpp
// (`whisper-cli`) and Whisper Base; terminal `/voice` also needs ffmpeg. --app-only skips all of it, so the app's
// microphone won't work after `pnpm bootstrap:app` until the steps below are done by hand.
//   whisper.cpp  macOS: bootstrap.sh runs brew install whisper-cpp (asks first)
//                Windows x64: bootstrap.ps1 downloads whisper-bin-x64.zip v1.8.3 into models\whisper\bin
//                Windows ARM64: this script downloads the same x64 build (it runs under x64 emulation)
//                Linux: this script builds whisper.cpp v1.8.3 with git + cmake + a C++ compiler into
//                       models/whisper/bin/whisper-cli (Debian/Ubuntu: sudo apt install git cmake build-essential)
//                Found as: PAWS_WHISPER_BIN, models/whisper/bin/whisper-cli, models/whisper/whisper-cli, then PATH.
//                TODO(security): the release zip and the git tag are not checked against a pinned hash.
//   ffmpeg       brew install ffmpeg · sudo apt install ffmpeg · winget install Gyan.FFmpeg (the OS scripts ask)
//   models       pnpm harness models pull whisper     (PAWS Whisper Base, bundled in models/whisper/ as two parts: joined and checked, no download)
//                pnpm harness models pull translator  (optional, Spanish only, 431 MiB)
//                Each asks for a typed yes and keeps the file only if its SHA-256 matches; --yes never downloads.
//   settings     PAWS_WHISPER_THREADS (default min(4, cores)), PAWS_WHISPER_GPU=1 (default CPU only),
//                PAWS_VOICE_MAX_SECONDS (default and max 30), PAWS_VOICE_TMPDIR, PAWS_FFMPEG_BIN,
//                PAWS_VOICE_INPUT (terminal microphone; macOS ":0", Linux "default"; required on Windows:
//                list names with `ffmpeg -list_devices true -f dshow -i dummy`)
//   check        pnpm doctor (the three voice lines), pnpm harness voice. Details: docs/voice-input.md

import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const args = process.argv.slice(2);
const isWindows = process.platform === "win32";
const WHISPER_TAG = "v1.8.3"; // the same release bootstrap.ps1 downloads
const whisperDir = join(root, "models", "whisper", "bin");
const whisperExe = isWindows ? "whisper-cli.exe" : "whisper-cli";

function exists(cmd, versionArg) {
  const r = spawnSync(cmd, [versionArg], { stdio: "ignore", shell: false });
  return !r.error;
}

let result;
if (isWindows) {
  const toPs = { "--skip-system": "-SkipSystem", "--skip-python": "-SkipPython", "--app-only": "-AppOnly", "--yes": "-Yes", "-y": "-Yes" };
  const psArgs = args.map((a) => toPs[a] ?? a);
  // Prefer PowerShell 7 (pwsh) when present; Windows PowerShell 5.1 always exists.
  const shell = exists("pwsh", "-Version") ? "pwsh" : "powershell";
  result = spawnSync(
    shell,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(here, "bootstrap.ps1"), ...psArgs],
    { stdio: "inherit" },
  );
} else {
  result = spawnSync("bash", [join(here, "bootstrap.sh"), ...args], { stdio: "inherit" });
}

if (result.error) {
  console.error(`Could not start the setup script: ${result.error.message}`);
  process.exit(1);
}
if (result.status === 0) await whisperGap();
process.exit(result.status ?? 1);

// ---------------------------------------------------------------- whisper.cpp on Linux and Windows ARM64

async function whisperGap() {
  if (args.includes("--app-only") || args.includes("--skip-system")) return;
  const linux = process.platform === "linux";
  const windowsArm = isWindows && process.arch === "arm64"; // bootstrap.ps1 already offers it on x64
  if ((!linux && !windowsArm) || whisperInstalled()) return;

  console.log("\n== whisper.cpp (voice input) ==");
  const what = linux ? `Build whisper.cpp ${WHISPER_TAG} from source into models/whisper/bin` : `Download whisper.cpp ${WHISPER_TAG} (x64 build, runs under emulation) into models\\whisper\\bin`;
  if (!(await confirm(`${what}?`))) {
    console.log("  skipped; voice input needs it (see the notes at the top of scripts/bootstrap.mjs)");
    return;
  }
  try {
    if (linux) buildLinux();
    else await downloadWindows();
    console.log(whisperInstalled() ? `  ok: whisper.cpp installed (${join(whisperDir, whisperExe)})` : "  whisper.cpp did not install; voice input stays off");
  } catch (e) {
    console.log(`  whisper.cpp not installed: ${e instanceof Error ? e.message : e}`);
  }
}

/** The same lookup as backend/src/speech/config.ts resolveWhisperBin and scripts/doctor.mjs. */
function whisperInstalled() {
  const bin = process.env.PAWS_WHISPER_BIN || [join(whisperDir, whisperExe), join(root, "models", "whisper", whisperExe)].find((p) => existsSync(p)) || "whisper-cli";
  const r = spawnSync(bin, ["--help"], { stdio: "ignore" });
  return !r.error && r.status === 0;
}

async function confirm(question) {
  if (args.includes("--yes") || args.includes("-y")) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`  ${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function run(cmd, cmdArgs, cwd) {
  const r = spawnSync(cmd, cmdArgs, { cwd, stdio: "inherit" });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(" ")} failed`);
}

function buildLinux() {
  const missing = ["git", "cmake"].filter((t) => !exists(t, "--version"));
  if (!exists("c++", "--version")) missing.push("a C++ compiler");
  if (missing.length) throw new Error(`needs ${missing.join(", ")} (Debian/Ubuntu: sudo apt install git cmake build-essential)`);
  const work = mkdtempSync(join(tmpdir(), "paws-whisper-"));
  try {
    run("git", ["clone", "--depth", "1", "--branch", WHISPER_TAG, "https://github.com/ggml-org/whisper.cpp", "src"], work);
    const src = join(work, "src");
    // Static libraries, so the one copied program needs nothing else from the build folder.
    run("cmake", ["-B", "build", "-DCMAKE_BUILD_TYPE=Release", "-DBUILD_SHARED_LIBS=OFF", "-DWHISPER_BUILD_TESTS=OFF"], src);
    run("cmake", ["--build", "build", "-j", "--config", "Release", "--target", "whisper-cli"], src);
    mkdirSync(whisperDir, { recursive: true });
    copyFileSync(join(src, "build", "bin", "whisper-cli"), join(whisperDir, "whisper-cli"));
    chmodSync(join(whisperDir, "whisper-cli"), 0o755);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function downloadWindows() {
  const work = mkdtempSync(join(tmpdir(), "paws-whisper-"));
  try {
    const url = `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_TAG}/whisper-bin-x64.zip`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed (${res.status}) from ${url}`);
    const zip = join(work, "whisper.zip");
    writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    run("tar", ["-xf", zip, "-C", work], work); // Windows 10+ ships bsdtar, which reads zip
    mkdirSync(whisperDir, { recursive: true });
    // As bootstrap.ps1: every .exe and .dll from the archive, flattened into models\whisper\bin.
    const copy = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) copy(p);
        else if ([".exe", ".dll"].includes(extname(e.name).toLowerCase())) copyFileSync(p, join(whisperDir, e.name));
      }
    };
    copy(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
