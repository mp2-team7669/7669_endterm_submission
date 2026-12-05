#!/usr/bin/env node
// Builds libpaws_whisper.so, Android voice input (src-tauri/src/whisper.rs calls it through FFI): whisper.cpp at a pinned
// commit, built static for arm64-v8a with the NDK, linked with the C entry point in src-tauri/whisper-android/.
// Needs NDK_HOME, git, and cmake + ninja on PATH (or the Android SDK's cmake). Output: ~/.cache/paws/libpaws_whisper.so,
// which scripts/prepare-android.mjs copies into jniLibs. scripts/prepare-android.mjs runs this when that file is missing.
//   node scripts/build-whisper-android.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WHISPER = { repo: "https://github.com/ggml-org/whisper.cpp.git", commit: "197887742188b0ca0368e350b6815e57a80e1375" };
const ABI = { name: "arm64-v8a", target: "aarch64-linux-android24", platform: "android-24" };

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ndk = process.env.NDK_HOME;
if (!ndk) throw new Error("Set NDK_HOME to the Android NDK.");
const host = { win32: "windows-x86_64", darwin: "darwin-x86_64", linux: "linux-x86_64" }[process.platform];
const exe = process.platform === "win32" ? ".exe" : "";
const clang = join(ndk, "toolchains/llvm/prebuilt", host, "bin", `clang++${exe}`);

const cache = join(homedir(), ".cache", "paws");
const src = join(cache, "whisper.cpp");
const build = join(cache, "whisper-android-build");
const out = join(cache, "libpaws_whisper.so");
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });

mkdirSync(cache, { recursive: true });
if (!existsSync(join(src, ".git"))) run("git", ["clone", "--filter=blob:none", WHISPER.repo, src]);
const head = execFileSync("git", ["-C", src, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (head !== WHISPER.commit) {
  run("git", ["-C", src, "fetch", "origin", WHISPER.commit]);
  run("git", ["-C", src, "checkout", "--detach", WHISPER.commit]);
}

run("cmake", [
  "-S", src, "-B", build, "-G", "Ninja",
  `-DCMAKE_TOOLCHAIN_FILE=${join(ndk, "build/cmake/android.toolchain.cmake")}`,
  `-DANDROID_ABI=${ABI.name}`, `-DANDROID_PLATFORM=${ABI.platform}`,
  "-DCMAKE_BUILD_TYPE=Release", "-DBUILD_SHARED_LIBS=OFF",
  // Portable arm64 code (no host CPU flags); OpenMP for the threads, linked statically below.
  "-DGGML_NATIVE=OFF", "-DGGML_OPENMP=ON",
  "-DWHISPER_BUILD_EXAMPLES=OFF", "-DWHISPER_BUILD_TESTS=OFF", "-DWHISPER_BUILD_SERVER=OFF",
]);
run("cmake", ["--build", build, "--target", "whisper"]);

// libc++_shared: the app already ships it (prepare-android.mjs), so whisper uses the same one as the Rust library.
run(clang, [
  `--target=${ABI.target}`, "-shared", "-fPIC", "-O2",
  "-I", join(src, "include"), "-I", join(src, "ggml/include"),
  "-x", "c", join(root, "frontend/src-tauri/whisper-android/paws_whisper.c"), "-x", "none",
  join(build, "src/libwhisper.a"),
  join(build, "ggml/src/libggml.a"), join(build, "ggml/src/libggml-cpu.a"), join(build, "ggml/src/libggml-base.a"),
  "-fopenmp", "-static-openmp", "-nostdlib++", "-lc++_shared", "-llog", "-lm", "-ldl",
  "-Wl,--gc-sections", "-s",
  "-o", out,
]);
console.log(`libpaws_whisper.so → ${out}`);
