/**
 * PAWS changes every day. These checks read the checkout's source and say whether the assumptions the
 * rig is built on still hold. They run at every start (warnings) and in `run.sh doctor`.
 * A failed check does not stop you; it tells you which part of the rig's output to distrust.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { PAWS_CLONE, PINNED_MODELS } from "./paws";

export interface Check {
  ok: boolean;
  label: string;
  detail: string;
}

const src = (rel: string): string | null => {
  const p = join(PAWS_CLONE, rel);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
};

/** Response kinds verdict.ts knows how to read. */
export const KNOWN_KINDS = ["answer", "batch_draft", "blocked", "clarify", "draft", "error", "schedule_form"];

/** Markers operator.ts uses to name a call, and where they must appear. */
export const CALL_MARKERS: [string, string][] = [
  ["PAWS_INTENT_PLANNER", "backend/src/pipeline/harness/turnV2.ts"],
  ["PAWS_MULTI_TASK_PLANNER", "backend/src/pipeline/harness/turnV2.ts"],
  ["Summarize the vetted search results", "backend/src/pipeline/harness/turnV2.ts"],
  ["You are the planning assistant of PAWS", "backend/assets/prompts/_preamble.txt"],
];

export function compatChecks(): Check[] {
  const out: Check[] = [];
  const turn = src("backend/src/pipeline/harness/turnV2.ts");
  const setup = src("backend/cli/harness/setup.ts");
  const schemas = src("backend/src/schemas/harness.ts");
  const transport = src("backend/src/pipeline/harness/transport.ts");
  const platform = src("backend/cli/harness/platform.ts");

  if (!turn || !setup || !schemas || !transport || !platform) {
    return [{ ok: false, label: "checkout present", detail: `missing PAWS files under ${PAWS_CLONE} (run setup.sh)` }];
  }

  for (const [marker, file] of CALL_MARKERS) {
    const s = src(file) ?? "";
    out.push({ ok: s.includes(marker), label: `call marker "${marker.slice(0, 32)}"`, detail: s.includes(marker) ? file : `not found in ${file}: the desk will label that call "unknown"` });
  }

  const sites = (turn.match(/completeWithRetries\(|runLlmLoop\(\{/g) ?? []).length;
  out.push({ ok: sites === 4, label: "model call sites in turnV2.ts", detail: sites === 4 ? "4, as expected" : `${sites} (rig built for 4): a new site's calls show as "unknown" or under an old name; read its system prompt with [v]` });

  const v2Line = 'createPipelineAgentV2({ platform, assets: nodeAssetSource(), transport, timezone, taggerOnly: !args.b.has("--fake-llm"), paymentLinks: true, gifts: true, tokens: true })';
  out.push({ ok: setup.includes(v2Line), label: "harness builds V2 as the rig mirrors it", detail: setup.includes(v2Line) ? "setup.ts unchanged" : "setup.ts makeAgent changed: watch/sim modes build the agent themselves and may now differ from `pnpm harness` (full mode still uses makeAgent)" });

  // The app agent: malnear builds createAppAgentV2 with the options the app's agent worker passes. Keys the
  // worker passes that malnear neither mirrors nor knows to be UI-only mean the app now runs differently.
  const worker = src("frontend/src/workers/agent.worker.ts") ?? "";
  // `createAppAgentV2({` today; `(USE_V2 ? createAppAgentV2 : createAppAgent)({` in late-November PAWS
  const call = /createAppAgentV2(?:\s*:\s*\w+\))?\(\{([\s\S]*?)\n\s*\}\);/.exec(worker)?.[1] ?? "";
  const keys = [...call.matchAll(/^\s*([a-zA-Z]+)\s*[:,]/gm)].map((m) => m[1]!);
  const KNOWN = ["platform", "assets", "extractor", "timezone", "wasmPaths", "taggerOnly", "paymentLinks", "onStage", "onTraceStep"];
  const unknownKeys = keys.filter((k) => !KNOWN.includes(k));
  const flagsSame = /taggerOnly:\s*true/.test(call) && /paymentLinks:\s*true/.test(call);
  out.push({
    ok: !!call && unknownKeys.length === 0 && flagsSame,
    label: "app agent options (agent.worker.ts)",
    detail: !call
      ? "agent.worker.ts no longer calls createAppAgentV2({...}): re-read how the app builds its agent"
      : unknownKeys.length || !flagsSame
        ? `the app's worker now passes ${unknownKeys.join(", ") || "other taggerOnly/paymentLinks values"}: mirror it in modes.ts buildAgent`
        : "malnear builds the app agent with the worker's options (taggerOnly, paymentLinks)",
  });

  const kinds = [...new Set([...schemas.matchAll(/kind: z\.literal\("([a-z_]+)"\)/g)].map((m) => m[1]!))];
  const unknown = kinds.filter((k) => !KNOWN_KINDS.includes(k));
  out.push({ ok: unknown.length === 0, label: "response kinds", detail: unknown.length ? `new kinds the verdict does not read: ${unknown.join(", ")} (shown as raw kind; read turns/NNN.json)` : kinds.join(", ") });

  const mirror = transport.includes("the assistant service gave an unexpected reply");
  out.push({ ok: mirror, label: "platformTransport malformed-reply rule", detail: mirror ? "malformed reply -> unavailable (the desk mirrors this)" : "transport.ts changed: the desk's handling of malformed wire replies may no longer match" });

  // Every model route in backend/src/llm (Routstr/NEAR, own NEAR key, OpenRouter, …) must make the call the desk mirrors.
  const gateCall = 'scanLeftovers(m.content, undefined, [], { ownText: m.role === "system" })';
  const llmDir = join(PAWS_CLONE, "backend/src/llm");
  const routes = existsSync(llmDir) ? readdirSync(llmDir).filter((f) => f.endsWith(".ts") && !f.includes(".test.")) : [];
  const calls = routes.flatMap((f) => [...(src(`backend/src/llm/${f}`) ?? "").matchAll(/scanLeftovers\([^\n]*\)/g)].map((m) => ({ f, call: m[0] })));
  const odd = calls.filter((c) => !c.call.startsWith(gateCall));
  const gateSame = calls.length > 0 && odd.length === 0;
  out.push({
    ok: gateSame,
    label: "outbound leak gate call (model routes)",
    detail: gateSame
      ? `the desk runs the same scanLeftovers call as ${[...new Set(calls.map((c) => c.f))].join(", ")}`
      : calls.length === 0
        ? "no model route in backend/src/llm calls scanLeftovers any more: re-read how PAWS gates outbound requests before trusting the desk's gate"
        : `called differently in ${[...new Set(odd.map((c) => c.f))].join(", ")}: update operator.ts's gate or it may refuse (or pass) requests real PAWS would not`,
  });

  const gated = platform.includes('notHere("Send preparation without an open profile")');
  out.push({ ok: gated, label: "harness platform shape", detail: gated ? "sidecarPlatform gates drafts on the profile (watch mode replaces only wallet, rpc, drafts)" : "platform.ts changed: re-read it before trusting watch mode" });
  return out;
}

/** What sync.sh last copied into target/paws (target/malnear-sync.json), or null when the copy is not synced. */
export interface SyncState {
  source: string;
  /** True for a pinned older copy (sync.sh --pin): it never follows your pulls. */
  pinned?: boolean;
  ref: string;
  sha: string;
  subject: string;
  date: string;
  schema: number | null;
  storage: string;
  complete: boolean;
  syncedAt: string;
}
export function syncState(): SyncState | null {
  // target/paws -> target/malnear-sync.json; a pinned target/paws-<sha8> -> target/malnear-sync-<sha8>.json
  const copy = basename(PAWS_CLONE.replace(/\/$/, ""));
  const p = join(PAWS_CLONE, "..", copy === "paws" ? "malnear-sync.json" : `malnear-sync-${copy.slice("paws-".length)}.json`);
  try {
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as SyncState) : null;
  } catch {
    return null;
  }
}

/** The latest commit in the synced-from PAWS checkout, read the way sync.sh reads it (no lfs, no lazy fetch). */
export function latestInSource(s: SyncState): string | null {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
  try {
    return execFileSync("git", ["-C", s.source, "rev-parse", "--verify", `${s.ref}^{commit}`], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** The PAWS version the rig runs: the synced commit when synced, else the copy's own git HEAD. */
export function pawsVersion(): { short: string; line: string } {
  const s = syncState();
  if (s?.complete) return { short: s.sha.slice(0, 8), line: `${s.sha.slice(0, 8)} ${s.date} ${s.subject} (synced from ${s.source} ${s.ref})` };
  try {
    const line = execFileSync("git", ["-C", PAWS_CLONE, "log", "-1", "--format=%h %cs %s"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { short: line.split(" ")[0] ?? "unknown", line };
  } catch {
    return { short: "unknown", line: "not a git checkout" };
  }
}

/** True when an LFS file is real content, not a ~130-byte pointer. */
export function lfsReal(rel: string): boolean {
  const p = join(PAWS_CLONE, rel);
  return existsSync(p) && statSync(p).size > 4096;
}

/**
 * The model folders the checkout's sidecar actually loads, read from its own security config
 * (backend/assets/config/paws.security.json). Falls back to the pre-Dec-2 names if a key is absent.
 */
function securityModels(): { guard: string; toolGuard: string | null; judge: string } {
  let cfg: { promptGuard?: { model?: string }; toolGuard?: { model?: string }; alignmentCheck?: { model?: string } } = {};
  try {
    cfg = JSON.parse(src("backend/assets/config/paws.security.json") ?? "{}");
  } catch {
    /* unreadable config: use the fallbacks */
  }
  return {
    guard: cfg.promptGuard?.model ?? "guard-deberta-xsmall",
    toolGuard: cfg.toolGuard?.model ?? null,
    judge: cfg.alignmentCheck?.model ?? "align-deberta-xsmall",
  };
}
export const SECURITY_MODELS = securityModels();

/**
 * Installed = every pinned file of the model is there with its pinned size (models.ts SECURITY_MODELS).
 * A model the checkout does not pin counts as installed when its onnx/model.onnx is real content
 * (what OnnxClassifier loads; a missing one is exactly what makes the guard fail open).
 */
export function modelInstalled(dir: string): { installed: boolean; detail: string } {
  const files = PINNED_MODELS[dir];
  if (!files) {
    const onnx = `models/${dir}/onnx/model.onnx`;
    return lfsReal(onnx)
      ? { installed: true, detail: `${dir} (not pinned in models.ts; ${onnx} present)` }
      : { installed: false, detail: `${dir}: ${onnx} missing (not pinned in models.ts, so copy or link the folder into target/paws/models/)` };
  }
  const bad = files.filter((f) => {
    const p = join(PAWS_CLONE, "models", dir, f.path);
    return !existsSync(p) || statSync(p).size !== f.bytes;
  });
  if (!bad.length) return { installed: true, detail: `${dir} (${files.length} files, sizes match the pins)` };
  // The weights and tokenizer are what the classifier runs; the rest is metadata (metrics, labels, config).
  const CORE = ["onnx/model.onnx", "tokenizer.json"];
  if (bad.every((f) => !CORE.includes(f.path)))
    return { installed: true, detail: `${dir} (weights and tokenizer match the pins; metadata differs from the release: ${bad.map((f) => f.path).join(", ")})` };
  // Present but not the pinned export: the repo can ship a newer model before models.ts's pins catch up
  // (e.g. PR #219's retrained tool guard). The sidecar loads whatever is in the folder, as the app does.
  if (lfsReal(`models/${dir}/onnx/model.onnx`) && existsSync(join(PAWS_CLONE, "models", dir, "tokenizer.json")))
    return { installed: true, detail: `${dir} (present; a different export than models.ts pins: ${bad.map((f) => f.path).join(", ")}; the sidecar loads it as the app does)` };
  return { installed: false, detail: `${dir}: ${bad.length}/${files.length} files missing or wrong size (${bad.map((f) => f.path).join(", ")})` };
}
