#!/usr/bin/env node
// PAWS environment check. Reports missing tools; installs nothing.
//
//   node scripts/doctor.mjs            quiet: prints only problems, never fails (used by postinstall)
//   node scripts/doctor.mjs --strict   prints everything, exits 1 if a required tool is missing
//
// Uses only Node built-ins so it works before any dependency is installed.

import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const strict = process.argv.includes("--strict");
const appOnly = process.argv.includes("--app-only");   // training tools are not checked
const isLinux = platform() === "linux";
const isWindows = platform() === "win32";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const inRoot = (...p) => join(root, ...p);

// Put ~/.cargo/bin and ~/.local/bin on PATH for the checks, so a fresh
// rustup/uv install is found even before the user opens a new terminal.
const sep = isWindows ? ";" : ":";
const extra = [join(homedir(), ".cargo", "bin"), join(homedir(), ".local", "bin"), join(homedir(), ".local", "share", "pnpm")];
const env = { ...process.env, PATH: [...extra, process.env.PATH ?? ""].join(sep) };

const fileSize = (path) => (existsSync(path) ? statSync(path).size : null);

/** "installed" when this computer's PDFium library and every OCR file have their pinned sizes. */
/** A file that is there and holds its content, not a Git LFS pointer left by a skipped `git lfs pull`. */
function lfsFile(path) {
  try {
    return !readFileSync(path).subarray(0, 40).toString().startsWith("version https://git-lfs");
  } catch {
    return false;
  }
}

function docreaderFiles() {
  const a = JSON.parse(readFileSync(inRoot("frontend", "src-tauri", "docreader", "assets.json"), "utf8"));
  const os = { linux: "linux", darwin: "mac", win32: "win" }[platform()];
  const lib = a.pdfium.targets[`${os}-${process.arch}`]?.lib;
  if (!lib) return null;
  const files = [{ path: inRoot("models", a.pdfium.dir, `${os}-${process.arch}`, lib.path.split("/").pop()), bytes: lib.bytes }, ...a.ocr.files.map((f) => ({ path: inRoot("models", a.ocr.dir, f.path), bytes: f.bytes }))];
  return files.every((f) => fileSize(f.path) === f.bytes) ? `installed (${a.pdfium.release}, ${a.ocr.name})` : null;
}

function findWhisperCli() {
  const exe = isWindows ? "whisper-cli.exe" : "whisper-cli";
  const bin =
    process.env.PAWS_WHISPER_BIN ||
    [inRoot("models", "whisper", "bin", exe), inRoot("models", "whisper", exe)].find((p) => existsSync(p)) ||
    "whisper-cli";
  const result = spawnSync(bin, ["--help"], { env, encoding: "utf8" });
  if (result.error || result.status !== 0) return null;
  const out = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return out.split(/\r?\n/).find((line) => line.trim())?.trim() || bin;
}

/** The tor the sidecar would use: as findTor() in backend/src/llm/routstrTor.ts. */
function torBin() {
  const candidates = [inRoot("backend", "native", "tor", isWindows ? "tor.exe" : "tor")];
  if (platform() === "darwin") candidates.push("/opt/homebrew/bin/tor", "/usr/local/bin/tor");
  return process.env.PAWS_TOR_BIN || candidates.find((p) => existsSync(p)) || "tor";
}

function run(cmd) {
  try {
    return execSync(cmd, { env, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return null;
  }
}

// Model names come from the security config, so the check follows it.
function securityConfig() {
  try {
    return JSON.parse(readFileSync(inRoot("backend", "assets", "config", "paws.security.json"), "utf8"));
  } catch {
    return null;
  }
}
const security = securityConfig();

// Only whether a key is set; the value is never printed.
function envKeySet(name) {
  if (process.env[name]) return true;
  try {
    return new RegExp(`^\\s*${name}\\s*=\\s*\\S`, "m").test(readFileSync(inRoot(".env.local"), "utf8"));
  } catch {
    return false;
  }
}

const checks = [
  {
    name: "Node.js 24.5+",
    required: true,
    test: () => {
      // --use-env-proxy (the Routstr route's driver) needs 24.5
      const [major, minor] = process.versions.node.split(".").map(Number);
      return major > 24 || (major === 24 && minor >= 5) ? `v${process.versions.node}` : null;
    },
    fix: "install Node 24.5+ (nvm install reads .nvmrc)",
  },
  { name: "pnpm", required: true, test: () => run("pnpm -v"), fix: "npm install -g pnpm  (Corepack is not bundled with Node 25+)" },
  { name: "Rust (cargo)", required: true, test: () => run("cargo -V"), fix: "pnpm bootstrap  (or install from rustup.rs)" },
  { name: "Git LFS", required: true, test: () => run("git lfs version"), fix: isLinux ? "sudo apt install git-lfs" : "install from git-lfs.com" },
  {
    name: "WebKitGTK 4.1 (Linux)",
    required: isLinux,
    skip: !isLinux,
    test: () => (run("pkg-config --exists webkit2gtk-4.1 && echo ok") ? run("pkg-config --modversion webkit2gtk-4.1") : null),
    fix: "pnpm bootstrap  (installs Tauri's system libraries)",
  },
  {
    name: "xdg-mime (Linux links)",
    required: false,
    skip: !isLinux,
    test: () => run("xdg-mime --version"),
    fix: "pnpm bootstrap  (or sudo apt install xdg-utils, needed so paws:// links open PAWS)",
  },
  {
    name: "C++ Build Tools (Windows)",
    required: isWindows,
    skip: !isWindows,
    test: () => {
      const vswhere = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
      if (!existsSync(vswhere)) return null;
      const comp = process.arch === "arm64" ? "Microsoft.VisualStudio.Component.VC.Tools.ARM64" : "Microsoft.VisualStudio.Component.VC.Tools.x86.x64";
      return run(`"${vswhere}" -products * -requires ${comp} -property displayName`) || null;
    },
    fix: "pnpm bootstrap  (installs 'Desktop development with C++')",
  },
  {
    name: "WebView2 (Windows)",
    required: isWindows,
    skip: !isWindows,
    test: () => {
      const guid = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
      for (const key of [
        `HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\${guid}`,
        `HKLM\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\${guid}`,
        `HKCU\\Software\\Microsoft\\EdgeUpdate\\Clients\\${guid}`,
      ]) {
        const out = run(`reg query "${key}" /v pv`);
        const m = out && out.match(/pv\s+REG_SZ\s+(\S+)/);
        if (m && m[1] !== "0.0.0.0") return m[1];
      }
      return null;
    },
    fix: "winget install Microsoft.EdgeWebView2Runtime",
  },
  {
    name: "Rust MSVC toolchain (Windows)",
    required: isWindows,
    skip: !isWindows,
    test: () => {
      const t = run("rustup show active-toolchain");
      return t && t.includes("msvc") ? t.split(" ")[0] : null;
    },
    fix: "rustup default stable-msvc",
  },
  {
    name: "Perl (Windows, SQLCipher)",
    required: isWindows,
    skip: !isWindows,
    test: () => (run(`perl -e "print $^O"`) === "MSWin32" ? run(`perl -e "print $^V"`) : null),
    fix: "winget install StrawberryPerl.StrawberryPerl",
  },
  {
    name: "Intent encoder (Git LFS)",
    required: true,
    test: () => {
      try {
        return readFileSync(inRoot("backend", "assets", "models", "encoder.onnx")).subarray(0, 40).toString().startsWith("version https://git-lfs")
          ? null
          : "downloaded";
      } catch {
        return null;
      }
    },
    fix: "git lfs pull --include=\"backend/assets/**\"",
  },
  // Tracked in git under models/, weights in Git LFS: a pointer file left by a skipped LFS pull is not a model.
  ...[
    ["Prompt Guard model", "promptGuard", "its stage fails open without it"],
    ["Tool-output guard model", "toolGuard", "its stage fails open without it"],
    ["Alignment judge model", "alignmentCheck", "without it, answers built from web results are withheld; other checks are skipped and say so"],
  ].map(([name, key, why]) => ({
    name,
    required: false,
    skip: !security,
    test: () => (lfsFile(inRoot("models", security[key].model, "onnx", "model.onnx")) ? security[key].model : null),
    fix: `git sparse-checkout add models (if this is a sparse checkout), then git lfs pull --include="models/**"  (${why})`,
  })),
  { name: "Routstr node (.env.local)", required: false, test: () => (["PAWS_ROUTSTR_URL", "PAWS_ROUTSTR_PUBKEY"].every(envKeySet) ? "set" : null), fix: "add PAWS_ROUTSTR_URL and PAWS_ROUTSTR_PUBKEY to .env.local (the chat's model calls go through the node, paid with a zkAPI note: pnpm harness zkapi deposit)" },
  { name: "NEARAI_API_KEY (.env.local)", required: false, test: () => (envKeySet("NEARAI_API_KEY") ? "set" : null), fix: "optional: your own NEAR AI key, the first fallback when the node can't answer (asked each time; or set it in Settings)" },
  { name: "Routstr client (backend/native/routstr)", required: false, test: () => (existsSync(inRoot("backend", "native", "routstr", "target", "release", isWindows ? "cu-2pc.exe" : "cu-2pc")) ? "built" : null), fix: "pnpm --filter @paws/core build:routstr  (needs git, cargo, npm)" },
  { name: "zkAPI keys (backend/native/zkapi)", required: false, test: () => (["request.pk", "request.vk", "withdrawal.pk"].every((f) => existsSync(inRoot("backend", "native", "zkapi", f))) ? "fetched" : null), fix: "node backend/scripts/fetch-zkapi.mjs  (the zkAPI note's proving keys, sha256-pinned)" },
  { name: "tor (the Routstr route's Tor)", required: false, test: () => (spawnSync(torBin(), ["--version"], { stdio: "ignore" }).status === 0 ? torBin() : null), fix: isWindows ? "pnpm bootstrap (downloads the Tor Expert Bundle into backend\\native\\tor), or set PAWS_TOR_BIN to a tor.exe" : isLinux ? "install tor with your package manager (sudo apt / dnf / pacman / zypper install tor), or set PAWS_TOR_BIN" : "brew install tor" },
  { name: "TAVILY_API_KEY (.env.local)", required: false, test: () => (envKeySet("TAVILY_API_KEY") ? "set" : null), fix: "add TAVILY_API_KEY=... to .env.local (terminal web search is off without it; the app uses the key from Settings)" },
  {
    name: "paws-storage (pnpm harness)",
    required: false,
    skip: appOnly,
    test: () => (existsSync(inRoot("frontend", "src-tauri", "target", "harness", isWindows ? "paws-storage.exe" : "paws-storage")) ? "built" : null),
    fix: "cd frontend/src-tauri && cargo build --profile harness --bin paws-storage",
  },
  // voice input (/voice in pnpm harness; docs/voice-input.md); files and sizes as pinned in backend/src/speech/config.ts
  { name: "whisper.cpp (voice input)", required: false, skip: appOnly, test: findWhisperCli, fix: isWindows ? "download whisper-bin-x64.zip from github.com/ggml-org/whisper.cpp/releases into models/whisper/bin (or pnpm bootstrap)" : "brew install whisper-cpp  (Linux: build github.com/ggml-org/whisper.cpp)" },
  { name: "ffmpeg (voice input)", required: false, skip: appOnly, test: () => run("ffmpeg -version")?.split("\n")[0] || null, fix: isWindows ? "winget install Gyan.FFmpeg" : isLinux ? "sudo apt install ffmpeg" : "brew install ffmpeg" },
  { name: "Whisper Base (voice input)", required: false, skip: appOnly, test: () => (fileSize(inRoot("models", "whisper", "ggml-base.bin")) === 147_951_465 ? "installed" : null), fix: "pnpm harness models pull whisper" },
  {
    name: "Translator (Spanish voice)",
    required: false,
    skip: appOnly,
    test: () => (["config.json", "generation_config.json", "tokenizer.json", "tokenizer_config.json", "onnx/encoder_model.onnx", "onnx/decoder_model_merged.onnx"].every((f) => existsSync(inRoot("models", "Xenova", "opus-mt-es-en", f))) ? "installed" : null),
    fix: "pnpm harness models pull translator  (only Spanish voice input needs it)",
  },
  // PDF invoices in chat: sizes as pinned in frontend/src-tauri/docreader/assets.json (the pull checks the SHA-256)
  { name: "Document reader (PDFium + OCR)", required: false, test: docreaderFiles, fix: "pnpm harness models pull docreader  (attaching invoices needs it)" },
  {
    name: "Document reader helper (paws-docreader)",
    required: false,
    // Where pnpm dev's helper must be (scripts/bundle-docreader.mjs --dev): macOS in its signed dev .app, Windows with
    // the pinned files beside it (the only folder its AppContainer can read).
    test: () => {
      const debug = inRoot("frontend", "src-tauri", "docreader", "target", "debug");
      const helper = platform() === "darwin" ? join(debug, "PAWSDocreader.app", "Contents", "MacOS", "paws-docreader") : join(debug, isWindows ? "paws-docreader.exe" : "paws-docreader");
      if (!existsSync(helper)) return null;
      return !isWindows || existsSync(join(debug, "docreader", "ocria-nano-1", "det.onnx")) ? "set up" : null;
    },
    fix: "node scripts/bundle-docreader.mjs --dev  (pnpm dev runs it; attaching invoices needs it)",
  },
  {
    name: "Rust cross-check targets (CI)",
    required: false,
    skip: appOnly,
    test: () => {
      const have = run("rustup target list --installed") ?? "";
      return ["x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc", "aarch64-apple-darwin", "x86_64-apple-darwin"].every((t) => have.includes(t)) ? "installed" : null;
    },
    fix: "rustup target add x86_64-unknown-linux-gnu x86_64-pc-windows-msvc aarch64-apple-darwin x86_64-apple-darwin",
  },
  { name: "uv (Python)", required: false, test: () => run("uv --version"), fix: "pnpm bootstrap  (or see docs.astral.sh/uv)" },
  { name: "rustfmt + clippy (CI)", required: false, skip: appOnly, test: () => (run("cargo fmt --version") && run("cargo clippy --version") ? "installed" : null), fix: "rustup component add rustfmt clippy" },
  { name: "Python 3 (CI gate)", required: false, skip: appOnly, test: () => run(isWindows ? "python --version" : "python3 --version"), fix: "install Python 3 (python3 .github/ci.py)" },
  { name: "gitleaks (CI secret scan)", required: false, skip: appOnly, test: () => run("gitleaks version"), fix: isWindows ? "winget install Gitleaks.Gitleaks" : "brew install gitleaks  (or github.com/gitleaks/gitleaks)" },
];

const results = checks
  .filter((c) => !c.skip)
  .map((c) => ({ ...c, version: c.test() }));

const problems = results.filter((r) => !r.version);
const missingRequired = problems.filter((r) => r.required);

if (strict || problems.length) {
  console.log("\nPAWS environment check");
  for (const r of strict ? results : problems) {
    const mark = r.version ? "\x1b[32m✓\x1b[0m" : r.required ? "\x1b[31m✗\x1b[0m" : "\x1b[33m!\x1b[0m";
    const detail = r.version ? r.version : `missing  → ${r.fix}`;
    console.log(`  ${mark} ${r.name.padEnd(28)} ${detail}`);
  }
  if (missingRequired.length) {
    console.log("\n  Run \x1b[1mpnpm bootstrap\x1b[0m to install what's missing.\n");
  }
}

process.exit(strict && missingRequired.length ? 1 : 0);