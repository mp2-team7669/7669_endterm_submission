// Shared helpers for the four wallet repros (wallet-name-case-overwrite, only-contacts-toggle, contact-edit-no-pin,
// account-name-dialog-mismatch). Each repro decides per checkout which wallet core it has:
//   * TypeScript (0f0de0c and other commits before e80ba165): backend/src/wallet/{ows,accounts}.ts
//   * Rust (e80ba165 and later, e.g. main 23852de7): frontend/src-tauri/src/wallet/store.rs, commands/*.rs, storage/*.rs
//
// rustCore(): builds paws-wallet-core (./_rust-wallet-core/make-core.mjs: the checkout's own Rust modules, no Tauri)
//   with `cargo build -j 2 --offline` into CARGO_TARGET_DIR (default below) and runs its harness for a repro.
// useOwsAddon(): the TS wallet calls OWS through a native addon that backend/src/wallet/ows.ts loads from
//   <checkout>/backend/native/ows-node.node (built by scripts/build-ows.mjs from the third_party/ows-core submodule).
//   The 0f0de0c worktree has neither the submodule nor the built addon, and the checkout must not be modified, so the
//   repro points that one path at an already-built addon (OWS_NODE_ADDON, default below) by wrapping fs.existsSync and
//   Node's CommonJS resolver for exactly that path. Nothing else is redirected.
// caseInsensitiveDir(): a real FAT filesystem (case-insensitive, like Windows/macOS defaults), made from an image file
//   with mkfs.vfat and mounted without root through udisks (udisksctl loop-setup / mount).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import Module, { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const CARGO_TARGET_DIR = process.env.CARGO_TARGET_DIR ?? `${process.env.HOME}/.cache/paws-tests/cargo-main`;
// a built OWS addon from a newer PAWS checkout (first one that exists), unless OWS_NODE_ADDON says otherwise
export const OWS_NODE_ADDON = process.env.OWS_NODE_ADDON ?? [
  `${process.env.HOME}/eth/PAWS/backend/native/ows-node.node`,
  `${process.env.HOME}/eth/paws-audit/target/paws/backend/native/ows-node.node`,
].find((p) => existsSync(p)) ?? `${process.env.HOME}/eth/PAWS/backend/native/ows-node.node`;

const out = (s: string) => process.stdout.write(s + "\n");

export type Core = "ts" | "rust" | "unknown";
export function walletCore(paws: string): Core {
  if (existsSync(`${paws}/frontend/src-tauri/src/wallet/store.rs`) && existsSync(`${paws}/frontend/src-tauri/src/commands/wallet.rs`)) return "rust";
  if (existsSync(`${paws}/backend/src/wallet/ows.ts`) && existsSync(`${paws}/backend/src/wallet/accounts.ts`)) return "ts";
  return "unknown";
}

export function shortCommit(paws: string): string {
  return spawnSync("git", ["-C", paws, "rev-parse", "--short=8", "HEAD"], { encoding: "utf8" }).stdout?.trim() || "unknown";
}

/** Builds paws-wallet-core for this checkout (no-op when up to date) and returns the harness binary, or exits 2. */
export function rustCore(paws: string): string {
  // generated build tree: kept next to the cargo cache, not in the tests folder (it is rebuilt from the checkout each time)
  const shadow = join(dirname(CARGO_TARGET_DIR), "shadow", shortCommit(paws));
  const gen = spawnSync("node", [join(HERE, "_rust-wallet-core/make-core.mjs"), paws, shadow], { encoding: "utf8" });
  if (gen.status !== 0) {
    out(`could not generate paws-wallet-core: ${gen.stderr}`);
    process.exit(2);
  }
  const manifest = gen.stdout.trim();
  out(`Rust: building paws-wallet-core from ${paws}/frontend/src-tauri/src (see _rust-wallet-core/make-core.mjs)`);
  out(`      cargo build -j 2 --offline --bin paws-repro   (CARGO_TARGET_DIR=${CARGO_TARGET_DIR})`);
  const t0 = Date.now();
  const b = spawnSync("cargo", ["build", "-j", "2", "--offline", "--manifest-path", manifest, "--bin", "paws-repro"], {
    encoding: "utf8",
    env: { ...process.env, CARGO_TARGET_DIR },
    maxBuffer: 64 << 20,
  });
  const log = (b.stderr ?? "") + (b.stdout ?? "");
  if (b.status !== 0) {
    out(`cargo build failed (exit ${b.status}):\n${log.split("\n").slice(-40).join("\n")}`);
    process.exit(2);
  }
  const warnings = (log.match(/^warning:/gm) ?? []).length;
  out(`      ${log.trim().split("\n").at(-1)?.trim()} (${((Date.now() - t0) / 1000).toFixed(0)} s, ${warnings} warnings)`);
  return join(CARGO_TARGET_DIR, "debug/paws-repro");
}

/** Runs a harness (`paws-repro <slug> args…`) and returns its JSON lines; exits 2 if it fails. */
export function runCore(bin: string, slug: string, args: string[]): Record<string, any>[] {
  const r = spawnSync(bin, [slug, ...args], { encoding: "utf8", maxBuffer: 16 << 20 });
  const lines = (r.stdout ?? "").split("\n").filter((l) => l.trim());
  let rows: Record<string, any>[];
  try {
    rows = lines.map((l) => JSON.parse(l));
  } catch {
    out(`harness printed non-JSON output:\n${r.stdout}\n${r.stderr}`);
    process.exit(2);
  }
  if (r.status !== 0) {
    out(`harness exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    process.exit(2);
  }
  return rows;
}

/** Makes <paws>/backend/src/wallet/ows.ts load OWS_NODE_ADDON when the checkout has no built addon. */
export function useOwsAddon(paws: string): string {
  const expected = `${paws}/backend/native/ows-node.node`;
  if (existsSync(expected)) return expected;
  if (!existsSync(OWS_NODE_ADDON)) {
    out(`no OWS addon: ${expected} is not built and ${OWS_NODE_ADDON} does not exist (set OWS_NODE_ADDON)`);
    process.exit(2);
  }
  const realExists = fs.existsSync;
  fs.existsSync = ((p: fs.PathLike) => (String(p) === expected ? true : realExists(p))) as typeof fs.existsSync;
  syncBuiltinESMExports();
  const M = Module as unknown as { _resolveFilename: (req: string, ...rest: unknown[]) => string };
  const realResolve = M._resolveFilename;
  M._resolveFilename = function (req: string, ...rest: unknown[]) {
    return realResolve.call(this, req === expected ? OWS_NODE_ADDON : req, ...rest);
  };
  return OWS_NODE_ADDON;
}

/** A real case-insensitive filesystem: a FAT image mounted through udisks. Returns its folder and a cleanup. */
export function caseInsensitiveDir(): { dir: string; describe: string; cleanup: () => void } {
  const work = mkdtempSync(join(tmpdir(), "paws-ci-"));
  const img = join(work, "fat.img");
  const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8" });
  let loop = "";
  let mounted = false;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (mounted) sh("udisksctl", ["unmount", "-b", loop, "--no-user-interaction"]);
    if (loop) sh("udisksctl", ["loop-delete", "-b", loop, "--no-user-interaction"]);
    rmSync(work, { recursive: true, force: true });
  };
  const fail = (what: string, r: ReturnType<typeof sh>) => {
    cleanup();
    out(`could not set up a case-insensitive filesystem: ${what}: ${(r.stderr || r.stdout || r.error?.message || "").trim()}`);
    process.exit(2);
  };
  process.on("exit", cleanup); // also on process.exit() from a failing step
  writeFileSync(img, "");
  let r = sh("truncate", ["-s", "64M", img]);
  if (r.status !== 0) fail("truncate", r);
  r = sh("mkfs.vfat", ["-n", "PAWSCI", img]);
  if (r.status !== 0) fail("mkfs.vfat", r);
  r = sh("udisksctl", ["loop-setup", "-f", img, "--no-user-interaction"]);
  loop = /as (\/dev\/loop\d+)/.exec(r.stdout)?.[1] ?? "";
  if (r.status !== 0 || !loop) fail("udisksctl loop-setup", r);
  r = sh("udisksctl", ["mount", "-b", loop, "--no-user-interaction"]);
  const dir = /at (\/\S+)/.exec(r.stdout)?.[1]?.replace(/\.$/, "") ?? "";
  if (r.status !== 0 || !dir) fail("udisksctl mount", r);
  mounted = true;
  const fsinfo = sh("findmnt", ["-n", "-o", "FSTYPE,OPTIONS", loop]).stdout.trim();
  return { dir, describe: `${loop} mounted at ${dir} (${fsinfo})`, cleanup };
}

/** Writes probe.txt and checks whether PROBE.TXT names the same file. */
export function isCaseInsensitive(dir: string): boolean {
  writeFileSync(join(dir, "probe.txt"), "x");
  const same = existsSync(join(dir, "PROBE.TXT"));
  rmSync(join(dir, "probe.txt"));
  return same;
}

/** Imports a frontend module of a checkout from a backend/ process: resolves "@/…" to frontend/src, stubs CSS/asset
 * imports, and provides the global React that the backend's tsconfig (classic JSX) expects. */
let frontendHooks = false;
export async function importFrontend(paws: string, rel: string): Promise<any> {
  const src = `${paws}/frontend/src/`;
  if (!frontendHooks) {
    frontendHooks = true;
    (Module as unknown as { registerHooks: (h: object) => void }).registerHooks({
      resolve(spec: string, ctx: unknown, next: (s: string, c: unknown) => unknown) {
        if (/\.(css|svg|png|jpg|webp)(\?.*)?$/.test(spec)) {
          return { url: "data:text/javascript,export default new Proxy({}, { get: (_, k) => String(k) })", shortCircuit: true };
        }
        if (spec.startsWith("@/")) {
          const base = src + spec.slice(2);
          for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
            if (existsSync(c) && !fs.statSync(c).isDirectory()) return next(c, ctx);
          }
        }
        return next(spec, ctx);
      },
      // Vite fills import.meta.env at build time; outside Vite it is undefined (frontend/src/lib/phone.ts reads
      // import.meta.env.VITE_PAWS_PHONE), so give the frontend files the desktop build's empty env
      load(url: string, ctx: unknown, next: (u: string, c: unknown) => { source?: unknown }) {
        const r = next(url, ctx);
        if (url.includes("/frontend/src/") && r.source != null) {
          const text = typeof r.source === "string" ? r.source : Buffer.from(r.source as Uint8Array).toString("utf8");
          if (text.includes("import.meta.env")) return { ...r, source: text.replaceAll("import.meta.env", "({ DEV: false, PROD: true, MODE: \"production\" })") };
        }
        return r;
      },
    });
    const React = await import(`${paws}/frontend/node_modules/react/index.js`);
    (globalThis as Record<string, unknown>).React = React.default ?? React;
  }
  return import(src + rel);
}
