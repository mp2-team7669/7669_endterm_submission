import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as util from "node:util";
import type { AlignmentJudge } from "../../src/security/alignmentCheck";
import { OnnxJudge } from "../../src/security/onnxJudge";
import { restrictToOwner } from "../../src/wallet/localPaths";
import { OnnxPromptGuard, type InjectionScorer } from "../../src/security/promptGuard";
import {
  parseSwitchList,
  resolveConfig,
  toolGuardConfig,
  type Mode,
  type ResolvedConfig,
  type SwitchName,
} from "../../src/security/switches";

// The phone's embedded Node has no checkout: PAWS_REPO_ROOT is its app data folder, laid out the same way
// (models/, backend/assets/config/), set by src-tauri/src/embedded_node.rs.
export const REPO_ROOT = process.env.PAWS_REPO_ROOT || resolve(fileURLToPath(import.meta.url), "../../../..");
// On the phone: the bridge folder's models/, the weights linked in from the APK's native libraries (embedded_node.rs).
export const MODELS_DIR = join(REPO_ROOT, "models");
/** The Routstr route's driver and helpers (backend/scripts/build-routstr.mjs). */
export const ROUTSTR_DIR = join(REPO_ROOT, "backend", "native", "routstr");
export const LOCAL_DIR = join(REPO_ROOT, ".paws-local");
export const CONFIG_FILE = join(REPO_ROOT, "backend", "assets", "config", "paws.security.json");
export const ENV_FILE = join(REPO_ROOT, ".env.local");

/** pnpm runs scripts inside backend/; resolve user paths against where they typed the command. */
export function userPath(p: string): string {
  return isAbsolute(p) ? p : resolve(process.env.INIT_CWD ?? process.cwd(), p);
}

export function readJsonFile(p: string): unknown {
  const full = userPath(p);
  if (!existsSync(full)) throw new Error(`file not found: ${p}`);
  try {
    return JSON.parse(readFileSync(full, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    throw new Error(`${p} is not valid JSON: ${(e as Error).message}`);
  }
}

export function loadEnvLocal(): Record<string, string | undefined> {
  if (!existsSync(ENV_FILE)) return {};
  const text = readFileSync(ENV_FILE, "utf8");
  if (util.parseEnv) return util.parseEnv(text);
  // The phone's embedded Node 18 has no util.parseEnv (20.12+): KEY=VALUE lines, optional quotes, # comments.
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined && !line.trimStart().startsWith("#")) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}

export function loadConfig(flags: { off?: string; monitor?: string; on?: string; config?: string }): ResolvedConfig & {
  configFile: string | null;
} {
  const file = flags.config ? userPath(flags.config) : CONFIG_FILE;
  const fileJson = existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) : undefined;
  if (flags.config && fileJson === undefined) throw new Error(`config file not found: ${flags.config}`);

  const flagSwitches: Partial<Record<SwitchName, Mode>> = {
    ...(flags.on ? parseSwitchList(flags.on, "on", "--on") : {}),
    ...(flags.monitor ? parseSwitchList(flags.monitor, "monitor", "--monitor") : {}),
    ...(flags.off ? parseSwitchList(flags.off, "off", "--off") : {}),
  };
  return {
    ...resolveConfig({ file: fileJson, env: process.env.PAWS_SECURITY, flags: flagSwitches }),
    configFile: fileJson === undefined ? null : file,
  };
}

/**
 * Models load once per process and only when a stage that needs them runs. The cache is shared by
 * every command in the process, so `pnpm paws shell` keeps them loaded between commands.
 */
const loadedGuards = new Map<string, Promise<InjectionScorer>>();
const loadedJudges = new Map<string, Promise<AlignmentJudge>>();

/** A failed load is not cached, so fixing the problem (e.g. downloading the model) works without a restart. */
function once<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let p = cache.get(key);
  if (!p) {
    p = load();
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

export function modelLoaders(cfg: ResolvedConfig["config"]) {
  return {
    guard: () =>
      once(loadedGuards, JSON.stringify(cfg.promptGuard), async () => {
        const dir = join(MODELS_DIR, cfg.promptGuard.model);
        if (!existsSync(join(dir, "onnx", "model.onnx"))) {
          throw new Error(
            `Prompt Guard model not found at models/${cfg.promptGuard.model}/onnx/model.onnx. ` +
              "Export it with `python -m training.train_guard_deberta export` (training/src) and copy it there.",
          );
        }
        return OnnxPromptGuard.load(MODELS_DIR, cfg.promptGuard);
      }),
    toolGuard: () =>
      once(loadedGuards, JSON.stringify(toolGuardConfig(cfg)), async () => {
        const tg = toolGuardConfig(cfg);
        const dir = join(MODELS_DIR, tg.model);
        if (!existsSync(join(dir, "onnx", "model.onnx"))) {
          throw new Error(
            `Tool Guard model not found at models/${tg.model}/onnx/model.onnx. ` +
              `Pull it with \`pnpm harness models pull guard\` or copy it to models/${tg.model}/onnx/model.onnx.`,
          );
        }
        return OnnxPromptGuard.load(MODELS_DIR, tg);
      }),
    judge: () =>
      once(loadedJudges, JSON.stringify(cfg.alignmentCheck.model), async () => {
        if (!existsSync(join(MODELS_DIR, cfg.alignmentCheck.model, "onnx", "model.onnx"))) {
          throw new Error(
            `Alignment judge model not found at models/${cfg.alignmentCheck.model}/onnx/model.onnx. ` +
              "Export it with `python -m training.distill_alignment export` (training/src) and copy it there.",
          );
        }
        return OnnxJudge.load(MODELS_DIR, cfg.alignmentCheck);
      }),
  };
}
