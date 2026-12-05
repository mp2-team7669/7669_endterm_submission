/**
 * ./run.sh doctor: is this machine ready, which modes can run, and what to do about anything missing.
 * Reads local files only; makes no network call and prints no secret.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { compatChecks, latestInSource, lfsReal, modelInstalled, pawsVersion, SECURITY_MODELS, syncState } from "./compat";
import { PAWS_CLONE } from "./paws";

type Level = "ok" | "warn" | "fail";
const rows: { level: Level; what: string; detail: string }[] = [];
const add = (level: Level, what: string, detail: string) => rows.push({ level, what, detail });
const has = (cmd: string, args: string[] = ["--version"]) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")[0]!.trim();
  } catch {
    return null;
  }
};

// Toolchain
const nvmrc = existsSync(join(PAWS_CLONE, ".nvmrc")) ? readFileSync(join(PAWS_CLONE, ".nvmrc"), "utf8").trim().replace(/^v/, "") : null;
const nodeMajor = Number(process.versions.node.split(".")[0]);
const wantMajor = nvmrc ? Number(nvmrc.split(".")[0]) : NaN;
add(!nvmrc || nodeMajor >= wantMajor ? "ok" : "fail", "node", `${process.versions.node}${nvmrc ? ` (PAWS wants ${nvmrc})` : ""}`);
const pnpm = has("pnpm");
add(pnpm ? "ok" : "fail", "pnpm", pnpm ?? "not found (npm i -g pnpm, or corepack enable)");

// Checkout
const pkg = join(PAWS_CLONE, "backend", "package.json");
if (!existsSync(pkg)) {
  add("fail", "PAWS checkout", `nothing at ${PAWS_CLONE} (run ./setup.sh)`);
} else {
  const link = lstatSync(PAWS_CLONE.replace(/\/$/, "")).isSymbolicLink();
  add("ok", "PAWS checkout", `${link ? `symlink -> ${realpathSync(PAWS_CLONE)}` : PAWS_CLONE} · ${pawsVersion().line}`);
  const sync = syncState();
  if (!sync) {
    add(link ? "ok" : "warn", "follows your PAWS pulls", link ? "symlink: always the checkout's own files" : "not set up: ./sync.sh --paws <your PAWS checkout> (then run.sh keeps the copy on your latest pull)");
  } else if (sync.pinned) {
    add("ok", "pinned older PAWS (--paws-at)", `${sync.sha.slice(0, 8)} ${sync.date} ${sync.subject}: frozen, does not follow your pulls · profile schema ${sync.schema ?? "?"} · paws-storage ${sync.storage}`);
  } else {
    const latest = latestInSource(sync);
    const same = latest === sync.sha;
    add(same ? "ok" : "warn", "follows your PAWS pulls", same ? `up to date with ${sync.ref} in ${sync.source} · profile schema ${sync.schema ?? "?"} · paws-storage ${sync.storage}` : `${sync.ref} in ${sync.source} is now ${latest?.slice(0, 8) ?? "unreadable"}; the next session syncs it (or ./sync.sh now)`);
  }
  const cli = join(PAWS_CLONE, "frontend/src-tauri/src/storage_cli.rs");
  const patched = existsSync(cli) && readFileSync(cli, "utf8").includes("MALNEAR-APP-LAYERS");
  if (!sync?.pinned) add(
    patched ? "ok" : "warn",
    "app layers in full mode (contacts, safety settings)",
    patched
      ? "paws-storage has malnear's contacts/safety methods: the app agent reads your profile's address book and settings"
      : "not patched into this copy: full mode has an empty address book (./sync.sh applies malnear/patches and rebuilds)",
  );
  add(existsSync(join(PAWS_CLONE, "node_modules", ".pnpm")) ? "ok" : "fail", "dependencies", existsSync(join(PAWS_CLONE, "node_modules", ".pnpm")) ? "installed" : "missing (cd target/paws && pnpm install --frozen-lockfile)");
  const lfs = ["backend/assets/models/encoder.onnx", "backend/assets/models/encoder_v2.onnx", "backend/assets/models/tagger_v2.onnx"].filter((f) => existsSync(join(PAWS_CLONE, f)));
  const pointers = lfs.filter((f) => !lfsReal(f));
  add(pointers.length ? "fail" : "ok", "Git LFS models", pointers.length ? `still LFS pointers: ${pointers.join(", ")} (git lfs install && git -C target/paws lfs pull)` : `${lfs.length} real files`);
}

// Security models
const ROLE_LABEL: Record<string, string> = {
  guard: "prompt guard (steps 2, 6c)",
  toolGuard: "tool-output guard",
  judge: "alignment judge (step 7)",
};
let anyMissing = false;
for (const [role, dir] of Object.entries(SECURITY_MODELS)) {
  if (!dir) continue;
  const m = modelInstalled(dir);
  if (!m.installed) anyMissing = true;
  add(m.installed ? "ok" : "warn", ROLE_LABEL[role] ?? role, m.installed ? m.detail : `${m.detail}; without it ${role === "judge" ? "step 7 says 'unavailable'" : "guard stages fail open"}`);
}
const gh = has("gh");
if (anyMissing) {
  add(gh ? "ok" : "warn", "GitHub CLI (to pull the models)", gh ? `${gh}; then: gh auth login (account with access to the PAWS repo), and in target/paws/backend: pnpm harness models pull guard ; pnpm harness models pull judge (each asks for a typed yes)` : "gh not found: install it (Arch: sudo pacman -S github-cli; macOS: brew install gh; others: cli.github.com), or copy the two model folders into target/paws/models/ from someone who has them");
}

// Mode-specific
const storageBin = process.env.PAWS_STORAGE_BIN ?? join(PAWS_CLONE, "frontend", "src-tauri", "target", "harness", "paws-storage");
const pinned = Boolean(syncState()?.pinned);
add(existsSync(storageBin) || pinned ? "ok" : "warn", "paws-storage (full mode only)", existsSync(storageBin) ? storageBin : pinned ? "not built in this pinned copy: sim and watch only (your profile is likely newer than this PAWS can open)" : "not built: ./setup.sh --full (needs Rust; ~2.3 GB build) or skip full mode");
const env = join(PAWS_CLONE, ".env.local");
const nearKey = existsSync(env) && /^NEARAI_API_KEY=\S+/m.test(readFileSync(env, "utf8"));
add(nearKey ? "ok" : "warn", "NEAR key (--near only)", nearKey ? ".env.local has NEARAI_API_KEY (value not shown)" : "no NEARAI_API_KEY in target/paws/.env.local: [r] will not work; everything else does");

// Disk
try {
  const s = statfsSync(PAWS_CLONE);
  const freeGb = (s.bavail * s.bsize) / 1e9;
  add(freeGb > 2 ? "ok" : "warn", "free disk", `${freeGb.toFixed(1)} GB`);
} catch {
  // statfs not available
}

// Compatibility
for (const c of compatChecks()) add(c.ok ? "ok" : "warn", `compat: ${c.label}`, c.detail);

const icon: Record<Level, string> = { ok: " ok ", warn: "WARN", fail: "FAIL" };
for (const r of rows) console.log(`[${icon[r.level]}] ${r.what}: ${r.detail}`);
const fail = rows.some((r) => r.level === "fail");
const full = existsSync(storageBin);
console.log(`\nModes: sim ${fail ? "NO" : "yes"} · watch ${fail ? "NO" : "yes (needs Tor reachability at run time)"} · full ${fail || !full ? "NO" : "yes (needs your PAWS profile + wallet)"}`);
console.log(fail ? "Fix the FAIL lines first." : "Next: ./run.sh selftest, then ./run.sh --help");
process.exit(fail ? 1 : 0);
