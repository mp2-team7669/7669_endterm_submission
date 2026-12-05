// Copy a local export (training/outputs/export) into backend/assets/.
// For an export made on Kaggle, use `pnpm unpack-runtime <paws_runtime.zip>` instead.
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { RUNTIME_ASSETS } from "./lib/runtime-assets.mjs";

const from = "training/outputs/export";
const missing = Object.keys(RUNTIME_ASSETS).filter((f) => !existsSync(`${from}/${f}`));
if (missing.length) {
  console.error(`missing in ${from}: ${missing.join(", ")}`);
  process.exit(1);
}
for (const [file, dest] of Object.entries(RUNTIME_ASSETS)) {
  mkdirSync(dest, { recursive: true });
  cpSync(`${from}/${file}`, `${dest}${file}`);
  console.log(`synced ${file} -> ${dest}`);
}
