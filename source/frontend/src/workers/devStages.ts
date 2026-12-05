/**
 * DEV ONLY: what the agent is doing, for the chat. TODO(frontend): remove this file (and its uses in
 * agent.worker.ts and features/chat) before release.
 *
 *   - the step it is on now, for the line under Mittens' thinking dots;
 *   - a trace of the turn, for the "steps" rows above each reply: every Bridge / Rust call the
 *     pipeline made, with its label, time, what went in and what came out.
 *
 * The pipeline itself is not changed. Instead, the Platform object handed to the app agent is
 * wrapped so each call reports itself. Steps that run inside the worker without a Platform call
 * (pending handling, prechecks, plan / output checks, the decider) aren't in the trace; intent
 * classification is shown from a re-run (agent.worker.ts) and the reply's audit closes the list.
 *
 * Live labels are fixed text. The trace's inputs and outputs are the real values (your message,
 * the masked model request, tool results) and are shown only on this screen, in dev builds; they
 * are never logged or sent anywhere.
 */
import type { Platform } from "@paws/core";
import type { TurnTraceCategory, TurnTraceStatus, TurnTraceStep } from "@paws/core/pipeline/harness/app";

export type StageListener = (stage: string | null) => void;
export type TraceCategory = TurnTraceCategory;
export type TraceStatus = TurnTraceStatus;

/** One row of the trace: a detailed pipeline step, a Bridge / Rust call, or the final audit result. */
export interface DevTraceEntry {
  label: string;
  /** Milliseconds it took; null for the result row or instant checks. */
  ms: number | null;
  /** What went in, as readable JSON (cut at MAX_CHARS). Null when there's nothing worth showing. */
  input: string | null;
  /** What came out, or the error. */
  output: string;
  failed: boolean;
  /** Optional rich metadata for categorized, scannable logs. */
  category?: TraceCategory;
  status?: TraceStatus;
  summary?: string;
}

/** Bridge / Rust call → what the pipeline is doing. `args` only picks between fixed labels. */
const LABELS: Record<string, Record<string, (args: unknown[]) => string>> = {
  security: {
    config: () => "Loading security settings",
    guard: (a) => (a[1] === "prompt_guard_tool_output" ? "Prompt Guard: checking tool results" : "Prompt Guard: checking your message"),
    align: () => "Alignment check (local judge)",
  },
  llmRemote: {
    complete: (a) => {
      const req = a[0] as { localModel?: string } | undefined;
      return req?.localModel ? `Asking local model (${req.localModel})` : "Asking the model (NEAR AI over Tor)";
    },
  },
  web: { search: (a) => `Searching the web${typeof a[0] === "string" && a[0] ? ` (${a[0].slice(0, 36)})` : ""}` },
  drafts: { prepareSend: () => "Preparing the send (build, estimate, simulate)", prepareSwap: () => "Preparing the swap (quote, simulate)" },
  rpc: { request: (a) => (typeof a[0] === "string" ? `Reading chain (${a[0]})` : "Reading the chain") },
  prices: { get: () => "Prechecks: prices" },
  wallet: { listWallets: () => "Checking your accounts", unlockedAddresses: () => "Checking your accounts" },
  contacts: { list: () => "Address book", add: () => "Saving the contact" },
  sessionMemory: { recent: () => "Session memory", addMentions: () => "Saving session memory", addTurn: () => "Saving session memory" },
  safetyPreferences: { get: () => "Safety settings", set: () => "Saving a safety setting" },
  transactions: { listTracked: () => "Reading your transactions" },
  pause: { status: () => "Prechecks: emergency stop" },
  documents: { take: () => "Taking the attached invoice from Rust", dismiss: () => "Dropping the invoice" },
};

/** Groups shown by label only: neither their arguments nor their result enter the trace (the extraction). */
const LABEL_ONLY: ReadonlySet<string> = new Set(["documents"]);

/** After these calls return, the next step runs in the worker with no Platform call of its own. */
const AFTER: Record<string, string> = { "security.guard:prompt_guard_input": "Intent classification and slots" };

const MAX_CHARS = 8_000;

/** Readable JSON for the trace: bigints as strings, cut at MAX_CHARS. */
export function show(value: unknown): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : (JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2) ?? String(value));
  } catch {
    text = String(value);
  }
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n… (${text.length - MAX_CHARS} more characters)` : text;
}

/** Collects one turn's trace. `record` is what withStages calls; `take` empties it. */
export function createTrace() {
  let entries: DevTraceEntry[] = [];
  return {
    record: (e: DevTraceEntry) => void entries.push(e),
    take(): DevTraceEntry[] {
      const out = entries;
      entries = [];
      return out;
    },
  };
}

export function toDevTraceEntry(s: TurnTraceStep): DevTraceEntry {
  return {
    label: s.label,
    ms: s.ms,
    input: s.input === null || s.input === undefined ? null : show(s.input),
    output: show(s.output),
    failed: s.failed || s.status === "blocked" || s.status === "failed",
    category: s.category,
    status: s.status,
    ...(s.summary ? { summary: s.summary } : {}),
  };
}

/**
 * Builds an append-only DevTrace stack from TurnTraceStep[]. Every call is kept in order, and any
 * tool/LLM label called more than once in the turn is numbered `(#1)`, `(#2)`, etc.
 */
export function toDevTraceStack(steps: readonly TurnTraceStep[]): DevTraceEntry[] {
  const counts = new Map<string, number>();
  for (const s of steps) counts.set(s.label, (counts.get(s.label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return steps.map((s) => {
    const entry = toDevTraceEntry(s);
    const total = counts.get(s.label) ?? 1;
    if (total > 1) {
      const idx = (seen.get(s.label) ?? 0) + 1;
      seen.set(s.label, idx);
      entry.label = `${s.label} (#${idx})`;
    }
    return entry;
  });
}

/**
 * Turns the rich backend/app TurnTraceStep[] timeline into categorized DevTraceEntry rows, appending
 * the final Result & full audit row. Falls back cleanly to `finishTrace` when unavailable.
 */
export function finishDetailedTrace(
  steps: readonly TurnTraceStep[],
  audit: { step: string; rule: string; timingsMs: Record<string, number>; llm?: { model: string | null; calls: number; tools: string[] } | null; skippedChecks?: string[] },
): DevTraceEntry[] {
  const out: DevTraceEntry[] = toDevTraceStack(steps);
  const llmSummary = audit.llm ? ` · ${audit.llm.calls} LLM call(s)${audit.llm.tools.length ? ` · tools=[${audit.llm.tools.join(", ")}]` : ""}` : "";
  const skippedNote = audit.skippedChecks?.length ? ` · ${audit.skippedChecks.length} skipped` : "";
  out.push({
    label: `Result: ${audit.step} · ${audit.rule}`,
    ms: audit.timingsMs.total ?? null,
    input: null,
    output: show(audit),
    failed: audit.step === "1_receive" && audit.rule === "internal.error",
    category: "result",
    status: audit.step === "1_receive" && audit.rule === "internal.error" ? "failed" : "ok",
    summary: `${audit.step} · ${audit.rule}${llmSummary}${skippedNote}`,
  });
  return out;
}

/**
 * DEV ONLY: partial trace when the user paused an in-flight v2 turn. Shows only the steps
 * completed up to the pause point and a closing paused row.
 */
export function finishPausedDetailedTrace(steps: readonly TurnTraceStep[], stageAtPause: string | null): DevTraceEntry[] {
  const out: DevTraceEntry[] = toDevTraceStack(steps);
  const totalMs = out.reduce((acc, s) => acc + (s.ms ?? 0), 0);
  out.push({
    label: stageAtPause ? `Paused at: ${stageAtPause}` : "Paused by user",
    ms: totalMs > 0 ? totalMs : null,
    input: null,
    output: stageAtPause ? `Stopped by user during "${stageAtPause}".` : "Stopped by user.",
    failed: false,
    category: "result",
    status: "skipped",
    summary: `Paused · ${steps.length} step(s) completed`,
  });
  return out;
}

/**
 * DEV ONLY: fallback partial trace when detailed v2 steps aren't available yet at pause time.
 */
export function finishPausedTrace(calls: DevTraceEntry[], stageAtPause: string | null): DevTraceEntry[] {
  const out = [...calls];
  const totalMs = out.reduce((acc, s) => acc + (s.ms ?? 0), 0);
  out.push({
    label: stageAtPause ? `Paused at: ${stageAtPause}` : "Paused by user",
    ms: totalMs > 0 ? totalMs : null,
    input: null,
    output: stageAtPause ? `Stopped by user during "${stageAtPause}".` : "Stopped by user.",
    failed: false,
    category: "result",
    status: "skipped",
    summary: `Paused · ${calls.length} call(s) completed`,
  });
  return out;
}

/**
 * A finished turn's trace: the recorded calls, the intent re-run placed right after Prompt Guard on
 * your message (where the pipeline classifies), and the reply's audit as the last row.
 */
export function finishTrace(
  calls: DevTraceEntry[],
  intent: { result: unknown; ms: number } | null,
  audit: { step: string; rule: string; timingsMs: Record<string, number> },
  intentLabel = "Intent classification and slots (re-run; session memory not applied)",
): DevTraceEntry[] {
  const out = [...calls];
  if (intent) {
    const row: DevTraceEntry = { label: intentLabel, ms: intent.ms, input: null, output: show(intent.result), failed: false };
    const guard = out.findIndex((e) => e.label === "Prompt Guard: checking your message");
    out.splice(guard + 1, 0, row);
  }
  out.push({ label: `Result: ${audit.step} · ${audit.rule}`, ms: audit.timingsMs.total ?? null, input: null, output: show(audit), failed: false });
  return out;
}

/**
 * The same Platform, reporting each call's label to `emit` and, with `record`, its input, output and
 * time. Only the groups and methods listed above are wrapped; everything else (and every result)
 * passes through unchanged.
 */
export function withStages(platform: Platform, emit: StageListener, record?: (e: DevTraceEntry) => void): Platform {
  const group = (name: string, target: object) =>
    new Proxy(target, {
      get(t, key, receiver) {
        const value: unknown = Reflect.get(t, key, receiver);
        const label = typeof key === "string" ? LABELS[name]?.[key] : undefined;
        if (!label || typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const text = label(args);
          emit(text);
          const t0 = performance.now();
          const result: unknown = Reflect.apply(value, t, args);
          if (!(result instanceof Promise)) return result;
          const hidden = LABEL_ONLY.has(name);
          const done = (output: unknown, failed: boolean) =>
            record?.({
              label: text,
              ms: Math.round(performance.now() - t0),
              input: hidden || !args.length ? null : show(args.length === 1 ? args[0] : args),
              output: hidden ? "(not shown)" : show(output),
              failed,
            });
          const after = AFTER[`${name}.${key as string}:${String(args[1])}`];
          void result.then(
            (r) => {
              done(r, false);
              if (after) emit(after);
            },
            (e: unknown) => done(e instanceof Error ? e.message : e, true),
          );
          return result;
        };
      },
    });
  return new Proxy(platform, {
    get(t, key, receiver) {
      const value: unknown = Reflect.get(t, key, receiver);
      return typeof key === "string" && key in LABELS && value !== null && (typeof value === "object" || typeof value === "function") ? group(key, value) : value;
    },
  });
}
