// Builds "paws-wallet-core": the smallest piece of a PAWS checkout's Rust app crate (frontend/src-tauri, lib name
// frontend_lib) that the four wallet repros need, compiled from the checkout's own source files without Tauri.
// Used by ../{wallet-name-case-overwrite,only-contacts-toggle,contact-edit-no-pin,account-name-dialog-mismatch}/repro.mts
// for commits where the wallet core is Rust (e80ba165 and later). Never writes inside the checkout.
//
// Why not the whole crate: it depends on github.com/ethereum/zkapi (git; not in the local cargo cache, and this audit
// runs offline) and on the full Tauri tree (too big for the ~2 GB of free RAM). So this builds a crate whose modules are
// the checkout's own files, through symlinks, with the same paths relative to each other:
//
//   <out>/backend -> <checkout>/backend                    (signing/*.rs include_str! backend/src/swap/*.json)
//   <out>/frontend/src-tauri/schema -> checkout's schema/   (storage.rs include_str!s the SQL migrations)
//   <out>/frontend/src-tauri/src/
//     error.rs, secrets/, wallet/, storage/                 symlinks to the checkout (unchanged)
//     commands/wallet.rs, commands/wallet/, commands/contacts.rs   symlinks (unchanged)
//     signing/<every entry but mod.rs>                      symlinks (unchanged)
//     signing/mod.rs   GENERATED: the checkout's signing/mod.rs minus two `mod` lines: `review` (needs storage::ens_payees,
//                      scheduler) and `vault_check` (needs crate::zkapi, i.e. the zkapi git crates). Nothing the repros
//                      call uses either; if anything did, the build would fail, not silently change.
//     storage.rs       GENERATED: the checkout's storage.rs minus the `pub mod` lines of the storage submodules
//                      listed in STORAGE_DROP below (notifications, schedules, … pull in scheduler/notifications/
//                      payment_request). Every line of code in it is unchanged.
//     commands/mod.rs  GENERATED: `pub mod contacts; pub mod wallet;` plus a stub `backend::Backend` (call_internal
//                      panics): commands/wallet.rs names it only in main_status/agent_status, which no repro calls
//     lib.rs           GENERATED: declares the modules above, plus `paws_harness` (the repro harnesses)
//     paws_harness/<slug>.rs -> ../<slug>/rust/repro.rs     (one module per repro, so it can call pub(crate) items)
//     bin/paws-repro.rs GENERATED: `paws-repro <slug> args…` runs that harness
//   Cargo.toml: GENERATED from the checkout's [dependencies] (same version requirements), minus tauri-*, specta*,
//     zkapi-*, paws-doclaunch, arboard; tauri and specta are replaced by ./stubs (no-op #[tauri::command],
//     #[specta::specta], #[derive(specta::Type)]; tauri::State; tauri::async_runtime = a tokio runtime), and
//     ark-bn254, light-poseidon, chacha20poly1305 by ../_rust-offline-shadow/stubs (panic if called: privacy-pool code
//     only, which no repro calls).
//   Cargo.lock: the checkout's own, copied once, so every shared crate keeps the version the app locks.
//
// Usage: node make-core.mjs <PAWS checkout> <out dir>      Prints the manifest path. Files are only rewritten when
// their content changes, so cargo rebuilds nothing on a second run.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SLUGS = ["wallet-name-case-overwrite", "only-contacts-toggle", "contact-edit-no-pin", "account-name-dialog-mismatch"];
const SIGNING_DROP = ["review", "vault_check"];
const STORAGE_DROP = ["api_keys", "buckets", "ens_payees", "gifts", "ledger", "notifications", "payment_links", "price_alerts", "schedules"];
const DEP_DROP = /^(tokio|tauri|tauri-[a-z-]+|specta|specta-typescript|tauri-specta|zkapi-[a-z]+|paws-doclaunch|arboard|chacha20poly1305|ark-bn254|light-poseidon) =/;

const [paws, outArg] = process.argv.slice(2).map((p) => (p ? resolve(p) : p));
if (!paws || !outArg) {
  console.error("usage: node make-core.mjs <PAWS checkout> <out dir>");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const runs = resolve(here, "..");
const crate = join(paws, "frontend/src-tauri");
const src = join(crate, "src");
for (const f of ["wallet/store.rs", "commands/wallet.rs", "commands/contacts.rs", "storage.rs", "signing/mod.rs", "secrets/mod.rs"]) {
  if (!existsSync(join(src, f))) {
    console.error(`no ${f} in ${src}: not a commit with the Rust wallet core`);
    process.exit(2);
  }
}
const out = outArg;
const shadow = join(out, "frontend/src-tauri");
const ssrc = join(shadow, "src");

function link(target, path) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) || isLink(path)) {
    if (isLink(path) && readlinkSync(path) === target) return;
    rmSync(path, { recursive: true, force: true });
  }
  symlinkSync(target, path);
}
function isLink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  if (isLink(path)) rmSync(path);
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  writeFileSync(path, text);
}
/** Removes `mod NAME;` declarations (with their visibility) for the given names; a name that is not there is skipped. */
function dropMods(text, names, file) {
  for (const n of names) {
    const re = new RegExp(`^[ \\t]*(pub(\\([a-z]+\\))? )?mod ${n};[ \\t]*\\n`, "m");
    if (!re.test(text)) continue; // older checkouts (e.g. 3f2941f) do not have this module yet: nothing to leave out
    text = text.replace(re, `// [paws-audit make-core.mjs] 'mod ${n};' left out of this build\n`);
  }
  return text;
}

link(join(paws, "backend"), join(out, "backend"));
link(join(crate, "schema"), join(shadow, "schema"));
for (const e of ["error.rs", "secrets", "wallet", "storage"]) link(join(src, e), join(ssrc, e));
for (const e of ["wallet.rs", "wallet", "contacts.rs"]) link(join(src, "commands", e), join(ssrc, "commands", e));
for (const e of readdirSync(join(src, "signing"))) if (e !== "mod.rs") link(join(src, "signing", e), join(ssrc, "signing", e));

const banner = (what) => `// GENERATED by paws-audit/runs/_rust-wallet-core/make-core.mjs from ${what}: see that script's header.\n`;
write(join(ssrc, "signing/mod.rs"), banner(join(src, "signing/mod.rs")) + dropMods(readFileSync(join(src, "signing/mod.rs"), "utf8"), SIGNING_DROP, "signing/mod.rs"));
write(join(ssrc, "storage.rs"), banner(join(src, "storage.rs")) + dropMods(readFileSync(join(src, "storage.rs"), "utf8"), STORAGE_DROP, "storage.rs"));
write(
  join(ssrc, "commands/mod.rs"),
  banner("nothing (module list)") +
    "pub mod contacts;\npub mod wallet;\n\n" +
    "/// AUDIT STUB, not the app's commands/backend.rs (the Node bridge: Tauri + process spawning). Only\n" +
    "/// commands/wallet.rs main_status/agent_status name it; no repro calls them, and this panics if anything does.\n" +
    "pub mod backend {\n    pub struct Backend;\n    impl Backend {\n" +
    "        pub fn call_internal(&self, _method: &str, _params: serde_json::Value, _timeout: std::time::Duration) -> Result<serde_json::Value, crate::error::AppError> {\n" +
    "            panic!(\"paws-audit stub: commands::backend is not part of this build\")\n        }\n    }\n}\n",
);
const mod = (s) => s.replace(/-/g, "_");
for (const s of SLUGS) link(join(runs, s, "rust/repro.rs"), join(ssrc, "paws_harness", `${mod(s)}.rs`));
write(join(ssrc, "paws_harness/mod.rs"), banner("nothing (module list)") + SLUGS.map((s) => `pub mod ${mod(s)};\n`).join(""));
write(
  join(ssrc, "lib.rs"),
  banner(`the module list of ${join(src, "lib.rs")}`) +
    "#![allow(dead_code, unused_imports)]\n" +
    "mod commands;\nmod error;\nmod secrets;\nmod signing;\nmod storage;\nmod wallet;\npub mod paws_harness;\n",
);
write(
  join(ssrc, "bin/paws-repro.rs"),
  banner("nothing (dispatcher)") +
    "fn main() {\n    let slug = std::env::args().nth(1).unwrap_or_default();\n    match slug.as_str() {\n" +
    SLUGS.map((s) => `        ${JSON.stringify(s)} => paws_wallet_core::paws_harness::${mod(s)}::main(),\n`).join("") +
    '        _ => {\n            eprintln!("usage: paws-repro <slug> args…");\n            std::process::exit(2)\n        }\n    }\n}\n',
);

// Cargo.toml from the checkout's [dependencies].
const toml = readFileSync(join(crate, "Cargo.toml"), "utf8");
const deps = /\n\[dependencies\]\n([\s\S]*?)\n\[/.exec(toml)?.[1];
if (!deps) throw new Error("no [dependencies] in the checkout's Cargo.toml");
const kept = deps.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#") && !DEP_DROP.test(l));
const edition = /^edition = "(\d+)"/m.exec(toml)?.[1] ?? "2021";
const stub = (n) => JSON.stringify(join(here, "stubs", n));
const shadowStub = (n) => JSON.stringify(join(runs, "_rust-offline-shadow/stubs", n));
write(
  join(shadow, "Cargo.toml"),
  `# GENERATED by paws-audit/runs/_rust-wallet-core/make-core.mjs from ${join(crate, "Cargo.toml")}: see that script's header.
[package]
name = "paws-wallet-core"
version = "0.0.0"
edition = "${edition}"
publish = false

[lib]
name = "paws_wallet_core"
path = "src/lib.rs"

[[bin]]
name = "paws-repro"
path = "src/bin/paws-repro.rs"

[dependencies]
${kept.join("\n")}
# stubs (see make-core.mjs)
tauri = { path = ${stub("tauri")} }
specta = { path = ${stub("specta")} }
chacha20poly1305 = { path = ${shadowStub("chacha20poly1305")} }
ark-bn254 = { path = ${shadowStub("ark-bn254")} }
light-poseidon = { path = ${shadowStub("light-poseidon")} }
# the harness runs the app's async code on tauri::async_runtime (stubs/tauri: a tokio runtime)
tokio = { version = "1", features = ["sync", "rt-multi-thread"] }

[profile.dev]
debug = 0
`,
);
if (!existsSync(join(shadow, "Cargo.lock"))) copyFileSync(join(crate, "Cargo.lock"), join(shadow, "Cargo.lock"));
console.log(join(shadow, "Cargo.toml"));
