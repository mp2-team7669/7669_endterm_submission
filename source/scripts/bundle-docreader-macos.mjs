#!/usr/bin/env node
// Builds the Apple Silicon tester installer. See build-scripts/macos/BUILD.md.
//
// Run without arguments to stage inputs, build and sign PAWS.app, create the DMG, and check the bundle.
// Use --stage, --sign-macos, --dmg-macos, or --check to run an individual packaging step.
// Staged files (frontend/src-tauri/binaries/, gitignored) are what
// src-tauri/tauri.final-macos.conf.json bundles: the helper as an externalBin (`paws-docreader-<triple>`, installed next
// to the app as `paws-docreader`) and only the files the helper loads, each checked against assets.json here and
// again by the helper before it loads them. The helper finds them from its own path (docreader/src/resources.rs).
// Uses only Node built-ins. Signing on macOS is ad hoc unless APPLE_SIGNING_IDENTITY is set.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkMacosBridge, stageMacosBridge } from "./lib/macos-bridge.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tauriDir = join(root, "frontend", "src-tauri");
const crate = join(tauriDir, "docreader");
const reminders = join(tauriDir, "reminders");
const staged = join(tauriDir, "binaries");
const pins = JSON.parse(readFileSync(join(crate, "assets.json"), "utf8"));
const exe = platform() === "win32" ? ".exe" : "";
const PRODUCT = "PAWS";

const fail = (msg) => {
  console.error(`bundle-docreader: ${msg}`);
  process.exit(1);
};
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });

const triple = () => {
  const line = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).split("\n").find((l) => l.startsWith("host: "));
  if (!line) fail("rustc -vV printed no host triple");
  return line.slice("host: ".length).trim();
};

/** This build's PDFium key in assets.json (same mapping as resources.rs pdfium_target and doctor.mjs). */
const pdfiumTarget = () => {
  const os = { linux: "linux", darwin: "mac", win32: "win" }[platform()];
  const key = `${os}-${process.arch}`;
  if (!pins.pdfium.targets[key]) fail(`no pinned PDFium for ${key}`);
  return key;
};

/** The files the helper loads, as [path inside docreader/, sha256]: the PDFium library, the OCR files it reads, the licence. */
function bundledFiles() {
  const lib = pins.pdfium.targets[pdfiumTarget()].lib;
  const name = lib.path.split("/").pop();
  const used = (p) => p === "LICENSE" || p.startsWith("det.") || p.startsWith("router.") || p.startsWith("rec_latin.");
  return [
    [`pdfium/${pdfiumTarget()}/${name}`, lib.sha256],
    ...pins.ocr.files.filter((f) => used(f.path)).map((f) => [`ocria-nano-1/${f.path}`, f.sha256]),
  ];
}

/** The first pinned file missing or changed in `dir`, as a sentence; null when all match. */
function pinProblem(dir) {
  for (const [rel, want] of bundledFiles()) {
    const path = join(dir, rel);
    if (!existsSync(path)) return `${rel} is missing`;
    if (sha256(path) !== want) return `${rel} doesn't match its pin in assets.json`;
  }
  return null;
}

function checkFiles(dir, what) {
  const problem = pinProblem(dir);
  if (problem) fail(`${what}: ${problem}`);
}

function stage() {
  const models = join(root, "models", "docreader");
  checkFiles(models, "models/docreader (run: pnpm harness models pull docreader)");
  run("cargo", ["build", "--release", "--locked", "-j", "2", "--manifest-path", join(crate, "Cargo.toml"), "--bin", "paws-docreader"]);
  rmSync(staged, { recursive: true, force: true });
  mkdirSync(staged, { recursive: true });
  copyFileSync(join(crate, "target", "release", `paws-docreader${exe}`), join(staged, `paws-docreader-${triple()}${exe}`));
  for (const [rel] of bundledFiles()) {
    mkdirSync(dirname(join(staged, "docreader", rel)), { recursive: true });
    copyFileSync(join(models, rel), join(staged, "docreader", rel));
  }
  copyFileSync(join(root, "docs", "third-party-notices.md"), join(staged, "third-party-notices.md"));
  // Personal reminders are a separate, text-only helper. It runs as a Tauri sidecar in a release
  // bundle, so it must be staged with the document helper without gaining access to its resources.
  run("cargo", ["build", "--release", "--locked", "-j", "2", "--manifest-path", join(reminders, "Cargo.toml"), "--bin", "paws-reminders"]);
  copyFileSync(join(reminders, "target", "release", `paws-reminders${exe}`), join(staged, `paws-reminders-${triple()}${exe}`));
  console.log(`bundle-docreader: staged paws-docreader-${triple()}${exe}, paws-reminders-${triple()}${exe} and ${bundledFiles().length} pinned files in frontend/src-tauri/binaries/`);
}

const bundleDir = join(tauriDir, "target", "release", "bundle");
const macApp = () => join(bundleDir, "macos", `${PRODUCT}.app`);

/** Where the built bundle keeps the helper and its folder, per OS (Tauri's layouts; resources.rs looks in the same places). */
function installed() {
  if (platform() === "darwin") {
    const helperApp = join(macApp(), "Contents", "Helpers", DEV_APP);
    return { helper: join(macApp(), "Contents", "MacOS", "paws-docreader"), resources: join(helperApp, "Contents", "Resources", "docreader") };
  }
  if (platform() === "win32") {
    // The .msi / NSIS installers hold the same files Tauri copies next to the release exe.
    const out = join(tauriDir, "target", "release");
    return { helper: join(out, "paws-docreader.exe"), resources: join(out, "docreader") };
  }
  const debs = existsSync(join(bundleDir, "deb")) ? readdirSync(join(bundleDir, "deb")).filter((d) => !d.endsWith(".deb")) : [];
  if (debs.length !== 1) fail("expected one unpacked .deb folder in target/release/bundle/deb (build with --bundles deb)");
  const data = join(bundleDir, "deb", debs[0], "data", "usr");
  return { helper: join(data, "bin", "paws-docreader"), resources: join(data, "lib", PRODUCT, "docreader") };
}

function signMacos() {
  if (platform() !== "darwin") fail("--sign-macos runs on macOS only");
  const app = macApp();
  if (!existsSync(app)) fail(`${app} not found (build with: tauri build --bundles app)`);
  stageMacosBridge(root, app);
  const id = process.env.APPLE_SIGNING_IDENTITY || "-";
  const { helper } = installed();
  // A dedicated bundle identity lets macOS initialize the helper's App Sandbox before it reads input.
  const helperApp = join(app, "Contents", "Helpers", DEV_APP);
  prepareMacosDocreader(helperApp, join(staged, `paws-docreader-${triple()}`), join(staged, "docreader"));
  rmSync(helper, { force: true });
  symlinkSync(`../Helpers/${DEV_APP}/Contents/MacOS/paws-docreader`, helper);
  rmSync(join(app, "Contents", "Resources", "docreader"), { recursive: true, force: true });
  // Ad-hoc code has no Team ID for hardened runtime to match against the hash-pinned PDFium library.
  const runtime = id === "-" ? [] : ["--options", "runtime"];
  const prover = join(app, "Contents", "MacOS", "paws-pool-prover");
  copyFileSync(join(tauriDir, "pool-prover", "target", "release", "paws-pool-prover"), prover);
  run("codesign", ["--force", ...runtime, "--sign", id, prover]);
  run("codesign", ["--force", ...runtime, "--entitlements", join(crate, "docreader.entitlements"), "--sign", id, helperApp]);
  run("codesign", ["--force", "--options", "runtime", "--entitlements", join(tauriDir, "macos-audio.entitlements"), "--sign", id, app]);
  makeMacosDmg();
}

function makeMacosDmg() {
  if (platform() !== "darwin") fail("--dmg-macos runs on macOS only");
  const app = macApp();
  run("codesign", ["--verify", "--strict", "--deep", app]);
  const dmgDir = join(bundleDir, "dmg");
  mkdirSync(dmgDir, { recursive: true });
  const version = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8")).version;
  const dmg = join(dmgDir, `${PRODUCT}_${version}_${process.arch}.dmg`);
  const source = mkdtempSync(join(dmgDir, ".image-"));
  try {
    run("/bin/cp", ["-cR", app, join(source, PRODUCT + ".app")]);
    symlinkSync("/Applications", join(source, "Applications"));
    run("hdiutil", ["create", "-volname", PRODUCT, "-srcfolder", source, "-ov", "-format", "UDZO", dmg]);
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
  console.log(`bundle-docreader: created the disk image with an Applications shortcut: ${dmg}`);
}

function check() {
  const { helper, resources } = installed();
  if (!existsSync(helper)) fail(`the bundle has no helper at ${helper}`);
  checkFiles(resources, "the bundle's docreader folder");
  if (platform() === "darwin") {
    const prover = join(macApp(), "Contents", "MacOS", "paws-pool-prover");
    const probe = spawnSync(prover, [], { encoding: "utf8", timeout: 10_000 });
    if (probe.status !== 1 || !probe.stderr.includes("Usage: paws-pool-prover")) {
      fail("the bundled Privacy Pools prover could not start");
    }
    checkMacosBridge(macApp());
    const ent = execFileSync("codesign", ["-d", "--entitlements", "-", "--xml", helper], { encoding: "utf8" });
    if (!ent.includes("com.apple.security.app-sandbox")) fail("the bundled helper is signed without its App Sandbox entitlement (run --sign-macos)");
  }
  if (platform() === "win32") {
    // The helper's AppContainer comes from the app's launcher (paws_doclaunch), so it can't run alone here; the
    // corpus test (docreader/tests/corpus.rs) runs the launcher on Windows CI.
    console.log("bundle-docreader: bundle files OK (Windows: the helper's run is covered by the corpus test)");
    return;
  }
  const pdf = readFileSync(join(root, "backend", "tests", "documents", "fixtures", "corpus", "clean.pdf"));
  const r = spawnSync(helper, [], { input: pdf, env: {}, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0 || !/^\{"ok":true/.test(r.stdout)) fail(`the bundled helper didn't accept clean.pdf (${r.error ?? r.signal ?? r.status}): ${r.stdout?.slice(0, 120) ?? ""}`);
  console.log("bundle-docreader: bundle OK (pinned files present; the bundled helper sandboxed itself and read clean.pdf)");
}

const DEV_APP = "PAWSDocreader.app";

/** Copies the pinned files into `dir`, skipping files that already match. */
function copyPinned(models, dir) {
  for (const [rel, want] of bundledFiles()) {
    const to = join(dir, rel);
    if (existsSync(to) && sha256(to) === want) continue;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(models, rel), to);
  }
}

function prepareMacosDocreader(app, exe, models) {
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  copyFileSync(exe, join(app, "Contents", "MacOS", "paws-docreader"));
  writeFileSync(
    join(app, "Contents", "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      "<plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>com.paws.docreader</string>" +
      "<key>CFBundleExecutable</key><string>paws-docreader</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n",
  );
  copyPinned(models, join(app, "Contents", "Resources", "docreader"));
}

function dev() {
  const warn = (msg) => {
    console.warn(`bundle-docreader --dev: ${msg}; attaching an invoice in pnpm dev will say it couldn't check it.`);
    process.exit(0);
  };
  const models = join(root, "models", "docreader");
  const problem = pinProblem(models);
  if (problem) warn(`models/docreader: ${problem} (run: pnpm harness models pull docreader)`);
  const r = spawnSync("cargo", ["build", "--locked", "-j", "2", "--manifest-path", join(crate, "Cargo.toml"), "--bin", "paws-docreader"], { stdio: "inherit" });
  if (r.status !== 0) warn("the helper didn't build");
  const debug = join(crate, "target", "debug");
  if (platform() === "win32") copyPinned(models, join(debug, "docreader"));
  if (platform() === "darwin") {
    const app = join(debug, DEV_APP);
    prepareMacosDocreader(app, join(debug, "paws-docreader"), models);
    const sign = spawnSync("codesign", ["--force", "--sign", "-", "--entitlements", join(crate, "docreader.entitlements"), app], { stdio: "inherit" });
    if (sign.status !== 0) warn("codesign failed");
  }
  console.log("bundle-docreader --dev: paws-docreader is ready for pnpm dev");
}

/** The installers built per OS: on macOS only the .app (the .dmg is made after the helper is re-signed). */
function build() {
  stage();
  // PAWS_BUNDLES narrows it (CI builds the .deb only); macOS always builds the .app and makes the .dmg itself.
  const bundles = platform() === "darwin" ? "app" : process.env.PAWS_BUNDLES || { win32: "msi,nsis", linux: "deb,appimage" }[platform()];
  const pnpm = platform() === "win32" ? "pnpm.cmd" : "pnpm";
  const env = platform() === "darwin" ? { ...process.env, VITE_PAWS_AGENT_STEPS: "1" } : process.env;
  run(pnpm, ["--filter", "frontend", "tauri", "build", "--config", "src-tauri/tauri.final-macos.conf.json", "--bundles", bundles], { cwd: root, env, shell: platform() === "win32" });
  if (platform() === "darwin") signMacos();
  check();
}

const mode = process.argv[2];
if (mode === undefined) build();
else if (mode === "--stage") stage();
else if (mode === "--sign-macos") signMacos();
else if (mode === "--dmg-macos") makeMacosDmg();
else if (mode === "--check") check();
else if (mode === "--dev") dev();
else fail(`unknown option ${mode}`);
