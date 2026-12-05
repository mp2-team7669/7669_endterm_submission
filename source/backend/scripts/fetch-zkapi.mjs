#!/usr/bin/env node
// @pipeline zkapi-payment
// Fetches zkAPI's proving and verifying keys for the ZKRoutstr deployment into backend/native/zkapi/ (gitignored):
//   the source archive of ethereum/zkapi at the commit ZKRoutstr-API/protocol/pins.json pins, checked against the
//   pinned archive sha256, then protocol/setup/v2-concession-dev/{request,withdrawal}.{pk,vk}, each checked against
//   the trusted deployment's sha256 (backend/assets/config/zkroutstr-deployment.json). Nothing unchecked is kept.
//
//   node backend/scripts/fetch-zkapi.mjs
//
// Needs network (GitHub) and `tar`. The `dev` setup is single-party: its maker could forge proofs (zkAPI's
// protocol/setup/v2-concession-dev/README.md); the Sepolia vault was deployed on it.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const backend = join(dirname(fileURLToPath(import.meta.url)), "..");
const pins = JSON.parse(readFileSync(join(backend, "..", "ZKRoutstr-API", "protocol", "pins.json"), "utf8"));
const deploymentFile = readFileSync(join(backend, "assets", "config", "zkroutstr-deployment.json"));
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const fail = (why) => {
  console.error(`fetch-zkapi: ${why}`);
  process.exit(1);
};

if (sha256(deploymentFile) !== pins.sepolia.trusted_deployment_sha256) fail("the deployment file is not the pinned one");
const d = JSON.parse(deploymentFile.toString("utf8")).trusted_deployment;
const { repo, commit, archive_sha256: archiveSha, setup_id: setup } = pins.upstreams.zkapi;
if (setup !== "dev" || d.setup_id !== "dev") fail(`expected the dev setup, pins say ${setup}`);
const want = {
  "request.pk": d.request_proving_key_sha256,
  "withdrawal.pk": d.withdrawal_proving_key_sha256,
  "request.vk": d.request_verifying_key_sha256,
};

const res = await fetch(`https://codeload.github.com/${repo}/tar.gz/${commit}`);
if (!res.ok) fail(`GitHub answered ${res.status}`);
const archive = Buffer.from(await res.arrayBuffer());
if (sha256(archive) !== archiveSha) fail(`the archive is ${sha256(archive)}, not the pinned ${archiveSha}`);

const tmp = mkdtempSync(join(tmpdir(), "paws-zkapi-"));
try {
  writeFileSync(join(tmp, "src.tgz"), archive);
  const files = Object.keys(want).map((f) => `*/protocol/setup/v2-concession-dev/${f}`);
  // GNU tar needs --wildcards for the patterns; bsdtar (macOS, Windows) matches them by default and refuses the flag.
  const gnu = /GNU tar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "");
  const tar = spawnSync("tar", ["-xzf", "src.tgz", "--strip-components", "4", ...(gnu ? ["--wildcards"] : []), ...files], { cwd: tmp, stdio: "inherit" });
  if (tar.status !== 0) fail("tar could not extract the setup keys");
  const out = join(backend, "native", "zkapi");
  mkdirSync(out, { recursive: true });
  for (const [name, expected] of Object.entries(want)) {
    const bytes = readFileSync(join(tmp, name));
    if (sha256(bytes) !== expected) fail(`${name} is ${sha256(bytes)}, not the deployment's ${expected}`);
    writeFileSync(join(out, name), bytes);
  }
  console.log(`zkapi keys ready: ${repo}@${commit.slice(0, 7)} setup ${setup}, in ${out}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
