#!/usr/bin/env node
// Applies malnear's patches to the rig's PAWS copy (target/paws) only. Idempotent: a block already there is
// replaced by the current one. Exit 0 = applied; 3 = the anchor is gone in this PAWS version (nothing changed);
// other = error. Usage: node apply.mjs <target/paws>
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const target = process.argv[2];
if (!target) {
  console.error("usage: node apply.mjs <target/paws>");
  process.exit(2);
}

// storage_cli.rs: insert the app-layer methods into handle()'s match, before the zkAPI arm.
const file = join(target, "frontend/src-tauri/src/storage_cli.rs");
const block = readFileSync(join(here, "storage_cli_app_layers.rs"), "utf8");
const BEGIN = "        // MALNEAR-APP-LAYERS";
const END = "        // END MALNEAR-APP-LAYERS\n";
const ANCHOR = "        // The zkAPI note's operations for the terminal's LLM calls";

let src = readFileSync(file, "utf8");
const b = src.indexOf(BEGIN);
if (b >= 0) {
  const e = src.indexOf(END, b);
  if (e < 0) {
    console.error(`${file}: malnear block has no end marker`);
    process.exit(1);
  }
  src = src.slice(0, b) + src.slice(e + END.length);
}
const at = src.indexOf(ANCHOR);
if (at < 0 || src.indexOf(ANCHOR, at + 1) >= 0) {
  console.error(`${file}: anchor not found once ("${ANCHOR.trim()}"); app layers not added to this PAWS version`);
  process.exit(3);
}
writeFileSync(file, src.slice(0, at) + block + src.slice(at));
console.log("  patch: paws-storage app layers (contacts, contact origins, safety settings)");
