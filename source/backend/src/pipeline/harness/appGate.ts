/**
 * The checks the background preference job (prefs/background.ts) runs before it acts on a message
 * (safety settings, contacts from chat, saved preferences). Same steps as the turn's own start:
 *   1. secret scrubbing on the WHOLE message (scrubSecrets)
 *   2. the meta-request check ("ignore your instructions…")
 *   3. Prompt Guard on the input (Platform.security.guard; the switch's mode is applied there)
 * and a local classification of the rest of the message (remainderIsSafe): a secret, a sensitive task
 * or an F_security intent means nothing is extracted or saved from the message.
 */
import type { Platform } from "../../platform/types";
import type { StageReport } from "../../schemas/harness";
import type { IntentResult } from "../../schemas/intent";
import { DEFAULT_CONFIG, type SecurityConfig } from "../../security/switches";
import { cleanMessage } from "../../tools/registry";
import { scrubSecrets } from "../intent/secrets";
import { isMetaRequest } from "./metaRequests";

/** Longer messages are left to the turn (which refuses them with its own message). */
export const GATE_MAX_CHARS = 2_000;

export type GateCheck = { ok: false } | { ok: true; cfg: SecurityConfig; stages: StageReport[]; skipped: string[] };

function guardStage(r: Awaited<ReturnType<Platform["security"]["guard"]>>): StageReport {
  return { stage: r.stage, mode: r.mode, ran: r.ran, flagged: r.flagged, blocked: r.blocked, failedOpen: r.failedOpen, score: r.score };
}

type Guard = (text: string) => ReturnType<Platform["security"]["guard"]>;

/** Steps 1–3 on the whole message. `guard`: the app's per-message Prompt Guard memo (one call per message). */
export async function checkWholeMessage(platform: Platform, text: string, guard: Guard = (t) => platform.security.guard(t, "prompt_guard_input")): Promise<GateCheck> {
  if (scrubSecrets(text).found.length) return { ok: false };
  if (isMetaRequest(text)) return { ok: false };
  let cfg: SecurityConfig = DEFAULT_CONFIG;
  const skipped: string[] = [];
  try {
    cfg = await platform.security.config();
  } catch (e) {
    skipped.push(cleanMessage(`security config could not be loaded, defaults used: ${e instanceof Error ? e.message : String(e)}`));
  }
  const stages: StageReport[] = [];
  try {
    const g = await guard(text);
    stages.push(guardStage(g));
    if (g.blocked || g.flagged) return { ok: false };
    if (g.failedOpen) skipped.push(cleanMessage(`Prompt Guard (your message) was skipped: ${g.error ?? "model unavailable"}`));
  } catch (e) {
    skipped.push(cleanMessage(`Prompt Guard (your message) could not run: ${e instanceof Error ? e.message : String(e)}`));
  }
  return { ok: true, cfg, stages, skipped };
}

/** The rest of a mixed message must be safe too. A failing classifier counts as not safe. */
export async function remainderIsSafe(classify: (text: string) => Promise<IntentResult>, remainder: string): Promise<boolean> {
  let r: IntentResult;
  try {
    r = await classify(remainder);
  } catch {
    return false;
  }
  return !(r.input_flags.includes("contains_secret") || r.status === "sensitive" || r.tasks.some((t) => t.status === "sensitive" || t.parent === "F_security"));
}
