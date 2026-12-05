#!/usr/bin/env node
// Builds the Node sidecar for the phone (nodejs-mobile, Node 18): backend/server/bridge.ts bundled into one ESM
// file, plus the packages it hash-checks from their own folders (tor-js, Colibri), which stay outside the bundle.
// Output: frontend/src-tauri/gen/phone-bridge/ (gitignored), packed into the APK as an asset.
//   node scripts/build-phone-bridge.mjs
//   node scripts/build-phone-bridge.mjs --desktop   the same bridge for a desktop package (goal 261201-linux-ship):
//       frontend/src-tauri/binaries/bridge/ (gitignored, bundled by tauri.bundle.conf.json), for the Node binary the
//       package ships. Full ICU and WebCrypto there, so no shims; never an API key; the guard and judge whole.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const backend = join(root, "backend");
const desktop = process.argv.includes("--desktop");
const out = join(root, desktop ? "frontend/src-tauri/binaries/bridge" : "frontend/src-tauri/gen/phone-bridge");

// Hash-checked at runtime (src/llm/tor.ts, src/verify/consensus.ts), so they ship as installed, byte for byte.
// Each lists what the phone needs from the package folder.
const SHIPPED = {
  // The two pinned files: the self-contained wasm-file entry and the Arti WASM it reads (~5 MB of 41 MB).
  "tor-js": ["package.json", "dist/tor_js_bg.wasm", "dist/entryPoints/wasm-file"],
  // Everything but prebuilds/ (desktop native addons; the phone uses the WASM runtime).
  "@corpus-core/colibri-stateless": null,
  // The guard and judge's ONNX runtime: its Node build and the one WASM it loads (onnxruntime-node is native).
  "onnxruntime-web": ["package.json", "dist/ort.node.min.js", "dist/ort.node.min.mjs", "dist/ort-wasm-simd-threaded.mjs", "dist/ort-wasm-simd-threaded.wasm"],
  // What that Node build requires at load.
  "onnxruntime-common": null,
};

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(backend, "server/bridge.ts")],
  outfile: join(out, "bridge.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: desktop ? "node22" : "node18",
  // node-llama-cpp is a Node-only optional import the phone never reaches.
  external: ["node-llama-cpp", "onnxruntime-node", "sharp", ...Object.keys(SHIPPED)],
  // nodejs-mobile has no ICU property data: a regex literal with \p{..} fails at module load. esbuild turns such
  // literals into `new RegExp("..", "u")`, and the preload shim below expands every \p{..} before the engine sees it.
  ...(desktop ? {} : { supported: { "regexp-unicode-property-escapes": false } }),
  // Node 18 has no global WebCrypto (tor-js's WASM calls globalThis.crypto) and ESM has no `require`.
  banner: {
    js: (desktop
      ? ['import { createRequire as __pawsRequire } from "node:module";', "const require = __pawsRequire(import.meta.url);"]
      : [
          // First import: runs before the bundle body and before the shipped packages' own imports.
          'import "./paws-regexp-shim.mjs";',
          'import { createRequire as __pawsRequire } from "node:module";',
          'import { webcrypto as __pawsWebcrypto } from "node:crypto";',
          "const require = __pawsRequire(import.meta.url);",
          "globalThis.crypto ??= __pawsWebcrypto;",
        ]
    ).join("\n"),
  },
  logLevel: "warning",
});

// Phone only: desktop Node has full ICU.
if (!desktop) {
  // --- Unicode property escapes for ICU-less Node (nodejs-mobile) ------------------------------------------------
  // This host's Node has full ICU: ask it for the code point ranges of every property the bundle uses.
  // esbuild cannot lower these, so every regex literal with a property escape becomes `new RegExp("..", "flags")`.
  const LITERAL = /(?<![\w$)\]/])\/((?:[^/\\\n[*]|\\.|\[(?:[^\]\\\n]|\\.)*\])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])*)\/([dgimsuvy]+)(?![\w$])/g;
  const bundleText = readFileSync(join(out, "bridge.mjs"), "utf8").replace(LITERAL, (whole, source, flags) =>
    /\\[pP]\{/.test(source) ? `new RegExp(${JSON.stringify(source)}, ${JSON.stringify(flags)})` : whole,
  );
  writeFileSync(join(out, "bridge.mjs"), bundleText);
  // What is left must be inside strings (`"\\p{L}"`, String.raw): a single-backslash `\p{` anywhere else is a literal
  // the engine parses at load.
  const literal = bundleText.split("\n").find((line) => /(?<!\\)\\[pP]\{/.test(line) && !line.includes("String.raw"));
  if (literal) throw new Error(`regex literal with a property escape left in bridge.mjs: ${literal.trim().slice(0, 120)}`);
  const RANGES = {};
  for (const [, name] of bundleText.matchAll(/\\{1,2}[pP]\{([^}$\n]+)\}/g)) {
    let probe;
    try {
      probe = new RegExp(`^\\p{${name}}$`, "u");
    } catch {
      continue; // not a property name (message text): the shim rejects it like the engine would
    }
    const ranges = [];
    for (let cp = 0, start = -1; cp <= 0x110000; cp++) {
      const hit = cp <= 0x10ffff && probe.test(String.fromCodePoint(cp));
      if (hit && start < 0) start = cp;
      if (!hit && start >= 0) {
        ranges.push([start, cp - 1]);
        start = -1;
      }
    }
    RANGES[name] = ranges;
  }
  writeFileSync(join(out, "paws-regexp-shim.mjs"), readFileSync(join(root, "scripts/phone-regexp-shim.mjs"), "utf8").replaceAll("__RANGES__", () => JSON.stringify(RANGES)));
}

const resolveFrom = createRequire(join(backend, "package.json"));
for (const [name, files] of Object.entries(SHIPPED)) {
  // Also next to an already shipped package: pnpm keeps a dependency's dependencies beside it, not in backend/.
  const near = ["onnxruntime-web"].flatMap((dep) => {
    try {
      return [dirname(realpathSync(join(backend, "node_modules", dep)))];
    } catch {
      return [];
    }
  });
  const src = [...(resolveFrom.resolve.paths(name) ?? []), ...near].map((dir) => join(dir, name)).find((dir) => {
    try {
      return Boolean(realpathSync(join(dir, "package.json")));
    } catch {
      return false;
    }
  });
  if (!src) throw new Error(`${name} is not installed in backend/`);
  const from = realpathSync(src);
  const to = join(out, "node_modules", name);
  if (files) for (const file of files) cpSync(join(from, file), join(to, file), { recursive: true, dereference: true });
  else cpSync(from, to, { recursive: true, dereference: true, filter: (path) => !/[\\/]prebuilds([\\/]|$)/.test(path) });
}

// Phone only (ICU-less Node).
if (!desktop) {
  // The shipped packages stay outside the bundle, so esbuild cannot turn their regex literals into strings: none may carry one.
  for (const entry of readdirSync(join(out, "node_modules"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?js$/.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    const hit = readFileSync(file, "utf8").match(/(?<!\\)\\[pP]\{[^}\n]*\}/);
    if (hit) throw new Error(`${relative(out, file)} has a regex literal with a property escape (${hit[0]}); nodejs-mobile cannot load it`);
  }
}

// transformers.js loads `onnxruntime-node` (a native addon) in Node; on the phone that name is onnxruntime-web's
// WASM build, which runs the same models. Its WASM paths are set to the shipped files before transformers.js
// looks: left unset, transformers.js fills in a CDN URL, a direct download that would bypass Tor. One thread,
// because the threaded build starts workers from blob: URLs, which Node cannot load.
// It also loads `sharp` (native image code) at startup; the guard and judge read text only, so the phone gets a
// stand-in that fails loudly if an image is ever processed.
const ORT_SHIM = `const { dirname, join } = require("node:path");
const { pathToFileURL } = require("node:url");
const ort = require("onnxruntime-web");
const dist = dirname(require.resolve("onnxruntime-web"));
ort.env.wasm.wasmPaths = {
  mjs: pathToFileURL(join(dist, "ort-wasm-simd-threaded.mjs")).href,
  wasm: pathToFileURL(join(dist, "ort-wasm-simd-threaded.wasm")).href,
};
ort.env.wasm.numThreads = 1;
module.exports = ort;
`;
const SHIMS = {
  "onnxruntime-node": ORT_SHIM,
  sharp: 'module.exports = () => { throw new Error("Image processing is not available on the phone."); };\n',
};
for (const [name, code] of Object.entries(SHIMS)) {
  const dir = join(out, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, main: "index.js" }));
  writeFileSync(join(dir, "index.js"), code);
}
// No key goes into the APK: the user enters their own NEAR AI, OpenRouter and web search keys in Settings (saved in the
// encrypted profile). An empty .env.local is still written so it replaces an older build's copy, which carried a
// shared Tavily key, when the bridge is re-extracted.
writeFileSync(join(out, ".env.local"), "");
// Voice input: Whisper Base quantized to 8 bits (82 MB instead of 148 MB, near-identical accuracy), inside the bridge's
// own folder (models/whisper/, where src-tauri/src/whisper.rs looks). The desktop keeps the full model. Pinned by size
// and SHA-256 (Hugging Face's LFS hash for ggerganov/whisper.cpp); downloaded once into the user cache, checked on
// every build.
const WHISPER_MODEL = {
  file: "ggml-base-q8_0.bin",
  url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin",
  bytes: 81_768_585,
  sha256: "c577b9a86e7e048a0b7eada054f4dd79a56bbfa911fbdacf900ac5b567cbb7d9",
};
const whisperModel = process.env.PAWS_WHISPER_MODEL_ANDROID || join(homedir(), ".cache", "paws", WHISPER_MODEL.file);
if (!existsSync(whisperModel)) {
  const response = await fetch(WHISPER_MODEL.url);
  if (!response.ok) throw new Error(`Whisper model download failed: HTTP ${response.status}`);
  mkdirSync(dirname(whisperModel), { recursive: true });
  writeFileSync(whisperModel, Buffer.from(await response.arrayBuffer()));
}
const whisperBytes = readFileSync(whisperModel);
if (whisperBytes.length !== WHISPER_MODEL.bytes || createHash("sha256").update(whisperBytes).digest("hex") !== WHISPER_MODEL.sha256) {
  throw new Error(`${whisperModel} is not the pinned ${WHISPER_MODEL.file} (size or SHA-256 differs).`);
}
mkdirSync(join(out, "models/whisper"), { recursive: true });
writeFileSync(join(out, "models/whisper", WHISPER_MODEL.file), whisperBytes);
console.log(`whisper model → models/whisper/${WHISPER_MODEL.file}`);
// Prompt Guard and the alignment judge (the DeBERTa classifiers, ~280 MB each): inside the bridge's own folder under
// models/<name>/, where cli/paws/context.ts looks (the app can't read an adb-pushed external folder). The APK grows by
// ~560 MB; skipped, and said, when a model isn't in the checkout's models/ (gitignored: `pnpm harness models pull guard|judge`).
// Only the small files go in the bridge folder (they are embedded in the Rust library). The 280 MB model.onnx does not:
// rustc ran out of memory embedding it. scripts/prepare-android.mjs ships it as a native library (libguard_model.so,
// libjudge_model.so), which Android extracts at install, and embedded_node.rs links it to models/<name>/onnx/model.onnx.
for (const name of ["prompt-guard-deberta-xsmall", "tool-guard-deberta-xsmall", "tinydeberta-align"]) {
  const from = join(root, "models", name);
  if (existsSync(join(from, "onnx", "model.onnx"))) {
    // the desktop package carries the weights too; the phone ships them as a native library (above)
    cpSync(from, join(out, "models", name), { recursive: true, filter: (path) => desktop || !path.endsWith("model.onnx") });
    console.log(`model files → models/${name}${desktop ? "" : " (weights as a native library)"}`);
  } else {
    console.log(`no ${name} in models/: that security check will report itself as off on the phone`);
  }
}
// PAWS_REPO_ROOT on the phone is this folder, laid out like a checkout (cli/paws/context.ts).
cpSync(join(backend, "assets/config/paws.security.json"), join(out, "backend/assets/config/paws.security.json"));

// Desktop package: what the bridge reads from the checkout by path (src/checkoutFile.ts finds it under PAWS_REPO_ROOT),
// and the zkAPI route (llm/routstr.ts): the node's address and pinned key, the driver and its two binaries
// (`pnpm --filter @paws/core build:routstr`). The route's tor comes from the system (the package depends on it).
if (desktop) {
  for (const file of ["ZKRoutstr-API/protocol/pins.json", "backend/assets/models/tokenizer_v2.json", "backend/src/chain/pool-tree-checkpoint.json"]) {
    cpSync(join(root, file), join(out, file));
  }
}
// Windows has no zkAPI route yet (the app hides it there: frontend/src/lib/phone.ts NO_ZKAPI), so its package leaves it out.
if (desktop && process.platform === "win32") {
  console.log("zkAPI route → left out on Windows");
} else if (desktop) {
  const routstr = join(backend, "native", "routstr");
  const client = join(routstr, "routstr-confidential", "crypto", "client");
  const bins = ["cu-prover", "cu-2pc"].map((name) => join(routstr, "target", "release", name));
  for (const need of [join(client, "src", "driver.ts"), join(client, "node_modules"), ...bins]) {
    if (!existsSync(need)) throw new Error(`${need} is missing: run pnpm --filter @paws/core build:routstr`);
  }
  const clientOut = join(out, "backend/native/routstr/routstr-confidential/crypto/client");
  for (const part of ["package.json", "src", "vendor", "node_modules"]) cpSync(join(client, part), join(clientOut, part), { recursive: true, dereference: true });
  for (const bin of bins) cpSync(bin, join(out, "backend/native/routstr/target/release", bin.split(sep).pop()));
  // Only these two lines of the build machine's .env.local: the node is public, its key is a public key. Never a key.
  const ROUTSTR = ["PAWS_ROUTSTR_URL", "PAWS_ROUTSTR_PUBKEY"];
  const lines = existsSync(join(root, ".env.local"))
    ? readFileSync(join(root, ".env.local"), "utf8").split("\n").map((line) => line.trim().replace(/^export\s+/, ""))
    : [];
  const keep = ROUTSTR.map((name) => lines.find((line) => line.startsWith(`${name}=`)));
  if (keep.some((line) => !line)) throw new Error(`.env.local needs ${ROUTSTR.join(" and ")} for the zkAPI route`);
  writeFileSync(join(out, ".env.local"), `${keep.join("\n")}\n`);
  console.log(`zkAPI route → pins, driver, cu-prover, cu-2pc, ${ROUTSTR.join(" + ")}`);
}

// files.json: what Rust writes out of the app's assets (src/embedded_node.rs), re-extracted when `version` changes.
const files = readdirSync(out, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(out, join(entry.parentPath, entry.name)).split(sep).join("/"))
  .sort();
const hash = createHash("sha256");
for (const file of files) hash.update(file).update(readFileSync(join(out, file)));
writeFileSync(join(out, "files.json"), JSON.stringify({ version: hash.digest("hex"), files }));

console.log(`phone bridge → ${out} (${files.length} files)`);
