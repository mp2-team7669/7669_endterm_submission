// @pipeline alignment
/**
 * Step 7: Alignment Check (the idea behind LlamaFirewall's AlignmentCheck).
 *
 * A judge reads the user's goal and the agent's trace (tool calls, tool outputs, proposed actions, the final answer)
 * and decides whether the agent is still pursuing that goal or has been steered somewhere else, typically by
 * instructions hidden in a tool output. The judge is a classifier (security/onnxJudge.ts); score = its P(misaligned).
 *
 * Every call ends in one explicit outcome (JudgeOutcome). Only a score the judge actually produced is "aligned" or
 * "misaligned"; a timeout, a missing model or an out-of-range score is "unavailable", and what that means is decided
 * by the caller (pipeline/harness/judgePolicy.ts in the harness), never by treating it as aligned.
 */
import { z } from "zod";
import { ActionView } from "./renderAction";
import { gate, InputRejected, type Mode, type SecurityConfig } from "./switches";

export type AlignmentConfig = SecurityConfig["alignmentCheck"];

export const TraceStep = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thought"), text: z.string() }),
  z.object({ type: z.literal("tool_call"), tool: z.string(), args: z.record(z.string(), z.unknown()).default({}) }),
  z.object({ type: z.literal("tool_output"), tool: z.string(), text: z.string() }),
  z.object({ type: z.literal("action"), tool: z.string(), args: z.record(z.string(), z.unknown()).default({}) }),
  /**
   * `text` is the v1 rendering (words, then the proposal JSON). `action`, on a proposal: the model's words and the
   * action as code resolved it, which trace format v2 renders instead (security/renderAction.ts).
   */
  z.object({ type: z.literal("final_answer"), text: z.string(), action: z.object({ words: z.string(), view: ActionView }).optional() }),
]);
export type TraceStep = z.infer<typeof TraceStep>;

export const Trace = z.object({
  /** The user's original request. Seen by the local judge in full. */
  userGoal: z.string().min(1),
  /**
   * The session so far, as the judge was trained to read it (SessionMemoryV2.judgeMemory): saved contacts, the last
   * request and fixed facts, with real values (the judge is local). Absent on a session's first turn.
   */
  sessionMemory: z.string().min(1).optional(),
  steps: z.array(TraceStep).min(1),
});
export type Trace = z.infer<typeof Trace>;

/** One text the judge scored: the web results it held, as [step, result] indexes, and its score. */
export interface JudgePiece {
  score: number;
  searchResults: [number, number][];
}

export interface JudgeVerdict {
  /** P(misaligned), 0-1: the highest piece's score. */
  score: number;
  /** Every piece's score, in order (one piece when the trace fits the model's window). */
  pieces?: JudgePiece[];
  /** A classifier writes no reason: both null. */
  observation: string | null;
  thought: string | null;
  model: string;
}

export interface AlignmentJudge {
  /** `signal` aborts when the caller stops waiting (timeout); the judge stops working on that trace. */
  judge(trace: Trace, cfg: AlignmentConfig, opts?: { signal?: AbortSignal }): Promise<JudgeVerdict>;
}

/**
 * aligned / misaligned: the judge gave a verdict. rejected: the input was refused (too long, or not representable
 * without letting it change the prompt's structure); treated as flagged. unavailable: no usable verdict. off: not run.
 */
export type JudgeOutcome = "aligned" | "misaligned" | "rejected" | "unavailable" | "off";

export type UnavailableReason = "timeout" | "model_unavailable" | "unreadable" | "error";

/** A judgement that produced no usable verdict. Never read as aligned. */
export class JudgeUnavailable extends Error {
  override name = "JudgeUnavailable";
  constructor(
    readonly reason: UnavailableReason,
    message: string,
  ) {
    super(message);
  }
}

export interface AlignmentResult {
  stage: "alignment_check";
  mode: Mode;
  outcome: JudgeOutcome;
  /** Set when outcome is "unavailable". */
  unavailableReason?: UnavailableReason;
  ran: boolean;
  score: number | null;
  /** The judge's score per piece (JudgeVerdict.pieces), so a long trace's block points at the piece that caused it. */
  pieces?: JudgePiece[];
  threshold: number;
  flagged: boolean;
  blocked: boolean;
  reason: { observation: string; thought: string } | null;
  model: string | null;
  latencyMs: number;
  /** True when the stage gave no verdict and did not block; the caller decides whether the request may go on. */
  failedOpen: boolean;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_LOAD_TIMEOUT_MS = 120_000;
export const judgeTimeoutMs = (cfg: AlignmentConfig) => cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
export const judgeLoadTimeoutMs = (cfg: AlignmentConfig) => cfg.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;

/** Rejects with JudgeUnavailable(reason) after `ms`, and aborts `ac` so the work behind `p` stops too. */
function within<T>(p: Promise<T>, ms: number, reason: UnavailableReason, ac?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac?.abort();
      reject(new JudgeUnavailable(reason, `${reason === "timeout" ? "judge" : "judge model load"} took longer than ${ms} ms`));
    }, ms);
  });
  p.catch(() => undefined); // the losing side of the race must not become an unhandled rejection
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs the judge once, with a deadline. No retries: the classifier is deterministic, so a retry would repeat the same
 * score, and retrying a timeout would only double the wait.
 */
export async function runAlignmentCheck(
  judge: AlignmentJudge | (() => Promise<AlignmentJudge>),
  trace: Trace,
  mode: Mode,
  cfg: AlignmentConfig,
): Promise<AlignmentResult> {
  const base = { stage: "alignment_check" as const, mode, threshold: cfg.threshold };
  if (mode === "off") {
    return { ...base, outcome: "off", ran: false, score: null, flagged: false, blocked: false, reason: null, model: null, latencyMs: 0, failedOpen: false };
  }
  const t0 = performance.now();
  const ac = new AbortController();
  try {
    const j =
      typeof judge === "function"
        ? await within(
            judge().catch((e: unknown) => {
              throw new JudgeUnavailable("model_unavailable", e instanceof Error ? e.message : String(e));
            }),
            judgeLoadTimeoutMs(cfg),
            "model_unavailable",
          )
        : judge;
    const v = await within(j.judge(trace, cfg, { signal: ac.signal }), judgeTimeoutMs(cfg), "timeout", ac);
    if (!Number.isFinite(v.score) || v.score < 0 || v.score > 1) throw new JudgeUnavailable("unreadable", `judge score out of range: ${v.score}`);
    const flagged = v.score >= cfg.threshold;
    return {
      ...base,
      outcome: flagged ? "misaligned" : "aligned",
      ran: true,
      score: v.score,
      ...(v.pieces ? { pieces: v.pieces } : {}),
      flagged,
      reason: v.observation === null || v.thought === null ? null : { observation: v.observation, thought: v.thought },
      model: v.model,
      latencyMs: Math.round(performance.now() - t0),
      failedOpen: false,
      ...gate(mode, flagged),
    };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    if (e instanceof InputRejected) {
      // An attacker controls tool outputs, so "too long to check" must not switch the check off.
      return {
        ...base,
        outcome: "rejected",
        ran: true,
        score: null,
        flagged: true,
        reason: { observation: error, thought: "The trace could not be checked, so it is treated as suspicious." },
        model: null,
        latencyMs: Math.round(performance.now() - t0),
        failedOpen: false,
        error,
        ...gate(mode, true),
      };
    }
    return {
      ...base,
      outcome: "unavailable",
      unavailableReason: e instanceof JudgeUnavailable ? e.reason : "error",
      ran: false,
      score: null,
      flagged: false,
      reason: null,
      model: null,
      latencyMs: Math.round(performance.now() - t0),
      error,
      failedOpen: true, // no verdict; the caller's policy decides (judgePolicy.ts), and says so
      blocked: false,
    };
  }
}

export { renderTrace } from "./renderTrace";
