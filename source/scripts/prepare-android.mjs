#!/usr/bin/env node
// Puts what the Android app needs next to its own library before `tauri android build`:
//   - nodejs-mobile's libnode.so (Node 18, pinned by SHA-256) and the NDK's libc++_shared.so into jniLibs,
//     for the embedded sidecar (src-tauri/src/embedded_node.rs);
//   - the phone bridge (scripts/build-phone-bridge.mjs), which the phone Vite build packs into the app.
// Needs NDK_HOME and an existing src-tauri/gen/android (`pnpm --filter frontend tauri android init`).
//   node scripts/prepare-android.mjs
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { readZip } from "./lib/zip.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const NODEJS_MOBILE = {
  url: "https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v18.20.4/nodejs-mobile-v18.20.4-android.zip",
  sha256: "bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af",
};
// Rust target ABI → the NDK's triple folder for libc++_shared.so.
const ABIS = { "arm64-v8a": "aarch64-linux-android" };

const ndk = process.env.NDK_HOME;
if (!ndk) throw new Error("Set NDK_HOME to the Android NDK.");
const jniLibs = join(root, "frontend/src-tauri/gen/android/app/src/main/jniLibs");
if (!existsSync(join(root, "frontend/src-tauri/gen/android"))) {
  throw new Error("Run `pnpm --filter frontend tauri android init` first.");
}

// Download once into the user cache; the hash is checked on every run, cached or not.
const cache = join(homedir(), ".cache", "paws");
const zipPath = join(cache, "nodejs-mobile-v18.20.4-android.zip");
if (!existsSync(zipPath)) {
  mkdirSync(cache, { recursive: true });
  const response = await fetch(NODEJS_MOBILE.url);
  if (!response.ok) throw new Error(`nodejs-mobile download failed: HTTP ${response.status}`);
  writeFileSync(zipPath, Buffer.from(await response.arrayBuffer()));
}
const zip = readFileSync(zipPath);
const actual = createHash("sha256").update(zip).digest("hex");
if (actual !== NODEJS_MOBILE.sha256) throw new Error(`nodejs-mobile zip hash ${actual} is not the pinned one.`);
const entries = readZip(zip);

const host = { win32: "windows-x86_64", darwin: "darwin-x86_64", linux: "linux-x86_64" }[process.platform];
for (const [abi, triple] of Object.entries(ABIS)) {
  const dir = join(jniLibs, abi);
  mkdirSync(dir, { recursive: true });
  const libnode = entries.find((e) => e.name === `bin/${abi}/libnode.so`);
  if (!libnode) throw new Error(`nodejs-mobile has no ${abi} libnode.so`);
  writeFileSync(join(dir, "libnode.so"), libnode.data);
  copyFileSync(join(ndk, "toolchains/llvm/prebuilt", host, "sysroot/usr/lib", triple, "libc++_shared.so"), join(dir, "libc++_shared.so"));
}

// Voice input: whisper.cpp compiled as an Android shared library (`libpaws_whisper.so`, called via Rust FFI in
// src-tauri/src/whisper.rs) so Android never spawns an external executable.
// Built by scripts/build-whisper-android.mjs (pinned whisper.cpp) when it isn't in the cache; the Rust library links
// against it, so the app does not build without it.
const whisperLib = process.env.PAWS_WHISPER_LIB_ANDROID || join(cache, "libpaws_whisper.so");
const staleCli = join(jniLibs, "arm64-v8a", "libwhisper_cli.so");
if (existsSync(staleCli)) rmSync(staleCli);
if (!existsSync(whisperLib)) execFileSync(process.execPath, [join(root, "scripts/build-whisper-android.mjs")], { stdio: "inherit" });
copyFileSync(whisperLib, join(jniLibs, "arm64-v8a", "libpaws_whisper.so"));
console.log("whisper native lib → jniLibs/arm64-v8a/libpaws_whisper.so");

// The guard and judge weights (~280 MB each) as native libraries: too big to embed in the Rust library (rustc ran out of
// memory), and an app can't read an adb-pushed folder. Extracted at install next to the other libraries; the app links
// them to models/<name>/onnx/model.onnx at startup (embedded_node.rs, `MODEL_LIBS`: keep the two lists in step).
for (const [name, lib] of [
  ["prompt-guard-deberta-xsmall", "libguard_model.so"],
  ["tool-guard-deberta-xsmall", "libtool_guard_model.so"],
  ["tinydeberta-align", "libjudge_model.so"],
]) {
  const weights = join(root, "models", name, "onnx", "model.onnx");
  if (existsSync(weights)) {
    copyFileSync(weights, join(jniLibs, "arm64-v8a", lib));
    console.log(`${name} weights → jniLibs/arm64-v8a/${lib}`);
  }
}

// The generated project (gitignored): libraries extracted to disk so the executable can run and the model weights can
// be linked (embedded_node.rs), the camera and microphone, portrait only. `tauri android init` on Windows writes these
// files with CRLF, so every edit matches either line ending, and one that finds nothing to change fails the build
// instead of shipping an APK whose security checks are silently off.
const app = join(root, "frontend/src-tauri/gen/android/app");
function ensure(file, done, edits) {
  let text = readFileSync(file, "utf8");
  for (const [marker, from, to] of edits) {
    if (text.includes(marker)) continue;
    const next = text.replace(from, to);
    if (next === text) throw new Error(`${file}: could not add ${marker}; regenerate it with \`tauri android init\``);
    text = next;
  }
  writeFileSync(file, text);
  console.log(done);
}
ensure(join(app, "build.gradle.kts"), "build.gradle.kts: native libraries extracted at install", [
  ["useLegacyPackaging", /android \{(\r?\n)/, "android {$1    packaging { jniLibs { useLegacyPackaging = true } }$1"],
]);
const INTERNET = /( *)<uses-permission android:name="android\.permission\.INTERNET" \/>(\r?\n)/;
ensure(join(app, "src/main/AndroidManifest.xml"), "AndroidManifest.xml: camera, microphone, portrait", [
  ["android.permission.CAMERA", INTERNET, '$&$1<uses-permission android:name="android.permission.CAMERA" />$2$1<uses-feature android:name="android.hardware.camera" android:required="false" />$2'],
  ["RECORD_AUDIO", INTERNET, '$&$1<uses-permission android:name="android.permission.RECORD_AUDIO" />$2$1<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />$2'],
  // The phone app stays in portrait: the screens are phone-shaped.
  ["android:screenOrientation", /<activity(\s)/, '<activity android:screenOrientation="portrait"$1'],
]);

execFileSync(process.execPath, [join(root, "scripts/build-phone-bridge.mjs")], { stdio: "inherit" });
console.log(`jniLibs → ${jniLibs}`);
