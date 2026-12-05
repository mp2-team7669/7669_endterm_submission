#!/usr/bin/env node
// @pipeline routstr-node
// Builds the client side of the Routstr node route into backend/native/routstr/ (gitignored):
//   routstr-confidential at the pinned commit, the client patch (ZKRoutstr-API/protocol/driver.patch: serve mode,
//   E2EE headers, the TLS pin, the offer from a file, the credential from CU_AUTH, --nonce-c), the client's prover
//   (cu-prover) and 2PC peer (cu-2pc), and the reference driver's dependencies (npm ci --ignore-scripts: no install
//   scripts run). The commit and the patch's sha256 come from ZKRoutstr-API/protocol/pins.json (protocol v1).
//
//   pnpm --filter @paws/core build:routstr
//
// Needs git, cargo and npm. RC_COMMIT must equal the node's commit; the patch is client side only.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const backend = join(dirname(fileURLToPath(import.meta.url)), "..");
const protocol = join(backend, "..", "ZKRoutstr-API", "protocol");
const pins = JSON.parse(readFileSync(join(protocol, "pins.json"), "utf8"));
const RC_REPO = `https://github.com/${pins.upstreams.routstr_confidential.repo}.git`;
const RC_COMMIT = pins.upstreams.routstr_confidential.commit;
const PATCH_SHA256 = pins.client.driver_patch.sha256;
const patch = join(protocol, "driver.patch");
const out = join(backend, "native", "routstr");
const src = join(out, "routstr-confidential");

function run(cmd, args, cwd, env = process.env) {
  // Windows: npm is npm.cmd, which Node runs only through a shell (the arguments here have no spaces or quotes).
  const r = spawnSync(cmd, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"], shell: process.platform === "win32" && cmd === "npm" });
  if (r.status !== 0) {
    console.error(`build-routstr: ${cmd} ${args.join(" ")} failed (${r.error?.message ?? `exit ${r.status}`})`);
    process.exit(1);
  }
}
const git = (...args) => spawnSync("git", ["-C", src, ...args], { encoding: "utf8" }).stdout.trim();

const patchSha = createHash("sha256").update(readFileSync(patch)).digest("hex");
if (patchSha !== PATCH_SHA256) {
  console.error(`build-routstr: driver.patch is ${patchSha}, not the pinned ${PATCH_SHA256}; the patch and pins.json disagree`);
  process.exit(1);
}

mkdirSync(src, { recursive: true });
if (!existsSync(join(src, ".git"))) run("git", ["init", "-q"], src);
// Byte-for-byte checkout on every OS: with Git for Windows' default autocrlf the files get CRLF and the patch won't apply.
run("git", ["config", "core.autocrlf", "false"], src);
run("git", ["fetch", "-q", "--depth", "1", RC_REPO, RC_COMMIT], src);
// A clean tree at the commit, then the patch: a rebuild never stacks it twice.
run("git", ["checkout", "-q", "-f", "FETCH_HEAD"], src);
run("git", ["clean", "-q", "-fdx", "-e", "crypto/client/node_modules"], src);
if (git("rev-parse", "HEAD") !== RC_COMMIT) {
  console.error(`build-routstr: the checkout is not ${RC_COMMIT}`);
  process.exit(1);
}
run("git", ["apply", "--whitespace=nowarn", patch], src);

run("cargo", ["build", "--release", "--locked", "-p", "zkbench", "-p", "twopc"], join(src, "crypto"), { ...process.env, CARGO_TARGET_DIR: join(out, "target") });
run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], join(src, "crypto", "client"));

for (const bin of ["cu-prover", "cu-2pc"]) {
  if (!existsSync(join(out, "target", "release", process.platform === "win32" ? `${bin}.exe` : bin))) {
    console.error(`build-routstr: ${bin} was not built`);
    process.exit(1);
  }
}
console.log(`routstr client ready: commit ${RC_COMMIT}, patch ${patchSha}, in ${out}`);
