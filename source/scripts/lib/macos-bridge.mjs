import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageMacosMlx } from "./macos-mlx.mjs";
import { stageMacosNodeRoute } from "./macos-node-route.mjs";

const nodeVersion = "v24.23.0";
const nodeArchives = {
  arm64: "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6",
  x64: "fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666",
};

export function stageMacosBridge(root, app) {
  const expected = nodeArchives[process.arch];
  if (!expected) throw new Error(`Unsupported macOS architecture: ${process.arch}`);
  const archive = `node-${nodeVersion}-darwin-${process.arch}`;
  const scratch = mkdtempSync(join(tmpdir(), "paws-macos-bridge-"));
  const runtime = join(app, "Contents", "Resources", "bridge");
  try {
    const tarball = join(scratch, `${archive}.tar.gz`);
    execFileSync("curl", ["-fsSL", "--retry", "2", "-o", tarball, `https://nodejs.org/dist/${nodeVersion}/${archive}.tar.gz`]);
    if (createHash("sha256").update(readFileSync(tarball)).digest("hex") !== expected) {
      throw new Error(`${archive} failed SHA-256 verification`);
    }
    execFileSync("/usr/bin/tar", ["-xzf", tarball, "-C", scratch, `${archive}/bin/node`, `${archive}/LICENSE`]);
    const deployed = join(scratch, "backend");
    execFileSync("pnpm", ["--filter", "@paws/core", "deploy", "--prod", "--legacy", "--frozen-lockfile", deployed], { cwd: root, stdio: "inherit" });

    rmSync(runtime, { recursive: true, force: true });
    mkdirSync(join(runtime, "backend"), { recursive: true });
    for (const entry of ["assets", "cli", "node_modules", "package.json", "server", "src"]) {
      cpSync(join(deployed, entry), join(runtime, "backend", entry), { recursive: true, verbatimSymlinks: true });
    }
    mkdirSync(join(runtime, "ZKRoutstr-API", "protocol"), { recursive: true });
    cpSync(join(root, "ZKRoutstr-API", "protocol", "pins.json"), join(runtime, "ZKRoutstr-API", "protocol", "pins.json"));

    const config = JSON.parse(readFileSync(join(root, "backend", "assets", "config", "paws.security.json"), "utf8"));
    mkdirSync(join(runtime, "models"));
    for (const model of new Set([config.promptGuard.model, config.toolGuard.model, config.alignmentCheck.model])) {
      cpSync(join(root, "models", model), join(runtime, "models", model), { recursive: true });
    }

    execFileSync(process.execPath, [
      "--import", "tsx", "scripts/lib/macos-voice.ts", join(runtime, "models"), join(root, "models"), join(scratch, "whisper"),
    ], { cwd: root, stdio: "inherit" });
    stageMacosMlx(root, join(runtime, "backend"), scratch);
    stageMacosNodeRoute(root, runtime, scratch);
    cpSync(join(scratch, archive, "bin", "node"), join(app, "Contents", "MacOS", "paws-node"));
    cpSync(join(scratch, archive, "LICENSE"), join(runtime, "node-LICENSE"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function checkMacosBridge(app) {
  const cwd = join(app, "Contents", "Resources", "bridge", "backend");
  const node = join(app, "Contents", "MacOS", "paws-node");
  const home = mkdtempSync(join(tmpdir(), "paws-macos-smoke-"));
  const requests = [
    { id: 1, method: "internal.status", params: {} },
    { id: 2, method: "security.guard", params: { stage: "prompt_guard_input", text: "What is my balance?" } },
    { id: 3, method: "security.guard", params: { stage: "prompt_guard_tool_output", text: "The estimated fee is 0.001 ETH." } },
    { id: 4, method: "models.list", params: {} },
  ];
  try {
    const r = spawnSync(node, ["--import", "tsx", "server/bridge.ts"], {
      cwd,
      env: { HOME: home, PATH: "/usr/bin:/bin", PAWS_BROKER_MANAGED: "1", PAWS_BROKER_DEV: "0", PAWS_BROKER_START_IDLE: "1" },
      input: requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
      encoding: "utf8",
      timeout: 60_000,
    });
    if (r.status !== 0) throw new Error(`Bundled bridge failed to start: ${r.error ?? r.stderr}`);
    const replies = new Map(r.stdout.trim().split("\n").map((line) => {
      const reply = JSON.parse(line);
      return [reply.id, reply];
    }));
    const models = replies.get(4);
    if (models?.ok !== true || (process.arch === "arm64" && !models.result.some((model) => model.id === "mistral-nemo-12b-mlx"))) {
      throw new Error("The bundled bridge did not list the Apple Silicon MLX comparison model.");
    }
    const status = replies.get(1);
    if (status?.ok !== true || status.result?.supported !== true) throw new Error("Bundled bridge did not answer status");
    for (const id of [2, 3]) {
      const guard = replies.get(id);
      if (guard?.ok !== true || guard.result?.ran !== true || guard.result.failedOpen) {
        throw new Error(`Bundled guard did not run: ${requests[id - 1].params.stage}`);
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  console.log("bundle-docreader: bundled Node bridge and both guards ran with no checkout or Node on PATH");
}
