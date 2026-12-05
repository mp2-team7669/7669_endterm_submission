// Builds a "shadow" Cargo package around a PAWS checkout's own Rust crate (frontend/src-tauri), so a repro harness
// can call the crate's private functions (wallet::store, commands::contacts, commands::wallet, …) without touching
// the checkout. Used by the repro.mts scripts in ../<slug>/ for commits where the wallet core is Rust.
//
// What the shadow is:
//   <out>/frontend/src-tauri/
//     Cargo.toml        the checkout's own, copied, with only the edits listed under "Why" below
//     Cargo.lock        the checkout's own, copied (cargo keeps every locked version it can)
//     build.rs, tauri.conf.json, capabilities/, schema/, icons/, docreader/, …   symlinks to the checkout
//     src/<every entry except lib.rs and bin/>                                  symlinks to the checkout
//     src/lib.rs        `include!("<checkout>/frontend/src-tauri/src/lib.rs");` then `pub mod paws_repro;`
//     src/paws_repro.rs symlink to the harness (../<slug>/rust/repro.rs)
//     src/bin/paws-repro.rs  `fn main() { frontend_lib::paws_repro::main() }`
//   <out>/backend -> <checkout>/backend   (the crate include_str!s a few files from there)
// So every module of the app is compiled from the checkout's own files, unchanged; the harness is one extra module
// of the same crate and can reach `crate::…` like the app's own code does.
//
// Why the Cargo.toml copy is edited (offline build on this machine):
//   * zkapi-browser / zkapi-types / zkapi-proof / zkapi-core (git dependency github.com/ethereum/zkapi) and
//     ark-bn254, light-poseidon, chacha20poly1305 are not in the local cargo cache, and the audit runs offline.
//     They are replaced by build-only stubs (./stubs/*) whose functions all panic with "offline build stub".
//     PAWS uses them only in its zkAPI payment code (src/zkapi, commands/zkapi.rs, signing/vault_check.rs) and in
//     the privacy-pool note code (signing/pool_field.rs, signing/pool_note.rs). None of the repros calls those;
//     a call would panic, never silently succeed.
//   * tauri gets its "test" feature (the checkout's own dev-dependency already enables it for `cargo test`), so the
//     harness can create a mock app and call the app's #[tauri::command] functions with real `State<…>` values.
//
// Usage: node make-shadow.mjs <PAWS checkout> <harness repro.rs> <out dir>
// Prints the shadow's manifest path. Never writes inside the checkout.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [paws, harness, out] = process.argv.slice(2).map((p) => (p ? resolve(p) : p));
if (!paws || !harness || !out) {
  console.error("usage: node make-shadow.mjs <PAWS checkout> <harness repro.rs> <out dir>");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const crate = join(paws, "frontend/src-tauri");
if (!existsSync(join(crate, "src/lib.rs"))) {
  console.error(`no Rust crate at ${crate}`);
  process.exit(2);
}

rmSync(out, { recursive: true, force: true });
const shadow = join(out, "frontend/src-tauri");
mkdirSync(join(shadow, "src/bin"), { recursive: true });
symlinkSync(join(paws, "backend"), join(out, "backend"));

for (const e of readdirSync(crate)) {
  if (["src", "Cargo.toml", "Cargo.lock", "target", "gen"].includes(e)) continue;
  symlinkSync(join(crate, e), join(shadow, e));
}
for (const e of readdirSync(join(crate, "src"))) {
  if (["lib.rs", "bin"].includes(e)) continue;
  symlinkSync(join(crate, "src", e), join(shadow, "src", e));
}
for (const e of readdirSync(join(crate, "src/bin"))) symlinkSync(join(crate, "src/bin", e), join(shadow, "src/bin", e));

writeFileSync(
  join(shadow, "src/lib.rs"),
  `// Shadow crate root: the checkout's own lib.rs, unchanged, plus the repro harness as one more module.\n` +
    `include!(${JSON.stringify(join(crate, "src/lib.rs"))});\n\npub mod paws_repro;\n`,
);
symlinkSync(harness, join(shadow, "src/paws_repro.rs"));
writeFileSync(join(shadow, "src/bin/paws-repro.rs"), "fn main() {\n    frontend_lib::paws_repro::main()\n}\n");

// Cargo.toml: the checkout's, with the offline stubs and tauri's test feature (see the header).
let toml = readFileSync(join(crate, "Cargo.toml"), "utf8");
const stubs = join(here, "stubs");
const edits = [];
const sub = (re, to, what) => {
  const before = toml;
  toml = toml.replace(re, to);
  if (toml !== before) edits.push(what);
};
sub(/^(zkapi-[a-z]+) = \{ git = "[^"]+", rev = "[^"]+"/gm, (_m, n) => `${n} = { path = ${JSON.stringify(join(stubs, n))}`, "zkapi-* -> stubs");
for (const n of ["chacha20poly1305", "ark-bn254", "light-poseidon"]) {
  sub(new RegExp(`^${n} = "=[^"]+"`, "m"), `${n} = { path = ${JSON.stringify(join(stubs, n))} }`, `${n} -> stub`);
}
sub(/^tauri = \{ version = "2", features = \[\] \}/m, 'tauri = { version = "2", features = ["test"] }', "tauri +test");
writeFileSync(join(shadow, "Cargo.toml"), toml);
cpSync(join(crate, "Cargo.lock"), join(shadow, "Cargo.lock"));
console.error(`shadow: ${shadow} (Cargo.toml edits: ${edits.join(", ") || "none"})`);
console.log(join(shadow, "Cargo.toml"));
