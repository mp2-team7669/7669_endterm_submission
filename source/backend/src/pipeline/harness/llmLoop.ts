/**
 * Step 6: the LLM loop (docs/tasks/harness-pipeline.md §4 step 6). Modelled on orchestrator/loop.ts
 * (budget, unique ids, inspector before the model sees a result), with the LlmPlan schema, format
 * repairs, network retries and the fallback model.
 *
 *   model reply ─► validatePlan (repair.ts)
 *       format error   -> one fixed repair message, up to pipeline.maxRepairs, then ask the user
 *       final          -> returned (6c output checks run in the orchestrator)
 *       proposal       -> returned (6b plan <-> slot check runs in the orchestrator)
 *       tool_calls     -> masked tools (tools/llm) -> inspector (Prompt Guard) -> toLlm() -> model
 *
 * Network and model errors are not the model's fault and never count as repairs:
 *   retryable (network, timeout, unavailable, rate_limited) -> up to pipeline.maxNetworkRetries more
 *     tries, backoff 1 s then 3 s, network errors on a fresh Tor circuit
 *   still failing with unavailable / timeout on the main model -> the fallback model (for the rest
 *     of the turn); a bad answer never triggers the fallback
 *   anything else (auth, quota, attestation, refused_unmasked, bad_request) -> stop: unreachable
 *
 * Everything the model sees after the first request goes through toLlm(): its own previous reply,
 * the repair message, and tool results.
 */
import { DEFAULT_TURN_LIMITS, type TraceEntry, type TurnLimits } from "../orchestrator/loop";
import type { PipelineOptions } from "../../security/switches";
import type { ToolRegistry } from "../../tools/registry";
import type { LlmErrorKind, LlmMessage, LlmPlan, LlmRequest, LlmResponse, LlmTransport, ProposalPlan } from "../../schemas/harness";
import type { ToolResult } from "../../schemas/tools";
import { toolResultsMessage } from "./buildPrompt";
import { fixedText, MaskingRefused, toLlm, type MaskContext } from "./mask";
import { repairMessage, repairReason, validatePlan, type PlanErrorCode } from "./repair";

export const BACKOFF_MS = [1_000, 3_000] as const;
const FALLBACK_ON: ReadonlySet<LlmErrorKind> = new Set(["unavailable", "timeout"]);

export interface LlmLoopStats {
  /** The model that gave the last reply. */
  model: string | null;
  /** Transport calls, retries included. */
  calls: number;
  repairs: number;
  networkRetries: number;
  fallbackUsed: boolean;
  toolCalls: number;
  /** The tools called, in order, as "name" or "name:error". Names only, never arguments or results. */
  tools: string[];
}

type FinalPlan = Extract<LlmPlan, { type: "final" }>;

export type LlmLoopResult = { trace: TraceEntry[]; stats: LlmLoopStats } & (
  | { status: "final"; plan: FinalPlan }
  | { status: "proposal"; plan: ProposalPlan }
  /** Ask the user to rephrase: repairs or rounds ran out, or a reply could not be masked to send back. */
  | { status: "ask_user"; reason: "repairs_exhausted" | "rounds_exhausted" | "unmaskable_reply"; lastError?: PlanErrorCode }
  /** "I can't reach the assistant right now." */
  | { status: "unreachable"; error: LlmErrorKind }
  /** A tool output was flagged by Prompt Guard. */
  | { status: "stopped"; reason: "TOOL_OUTPUT_BLOCKED" }
);

export interface LlmLoopOptions {
  transport: LlmTransport;
  /** From buildPrompt(): system + user, already masked. */
  messages: readonly LlmMessage[];
  /** The masked tools (tools/llm) for this parent. */
  registry: ToolRegistry;
  mask: MaskContext;
  /** Slot names of the current request. */
  slots: readonly string[];
  options: Pick<PipelineOptions, "models" | "maxRepairs" | "maxNetworkRetries" | "llmTimeoutMs">;
  limits?: TurnLimits;
  /** JSON schema of LlmPlan, sent as response_format where the model takes it. */
  responseSchema?: Record<string, unknown>;
  maxTokens?: number;
  /** On-device local model id when running locally. */
  localModel?: string;
  /** Runs on every tool result before the model sees it. A throw stops the turn (fail closed). */
  inspectToolResult?: (entry: TraceEntry) => Promise<{ stop: boolean }>;
  /** Optional post-guard tagger/vault hook on vetted tool outputs (before masking for the model). */
  onToolResultVetted?: (entry: TraceEntry) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * One model reply with this loop's network policy, for callers that make single calls (the v2 turn,
 * goal 261126-trial-pipeline): retryable errors get up to `maxNetworkRetries` more tries (backoff 1 s
 * then 3 s; a network error retries on a fresh Tor circuit); still unavailable / timeout -> the
 * fallback model once. Anything else (auth, quota, attestation, refused_unmasked, bad_request) stops.
 */
export interface LlmAttemptEvent {
  call: number;
  model: string;
  fallbackUsed: boolean;
  ms: number;
  res: LlmResponse;
}

export async function completeWithRetries(
  transport: LlmTransport,
  req: Omit<LlmRequest, "model" | "freshCircuit">,
  o: {
    models: { main: string; fallback: string };
    maxNetworkRetries: number;
    sleep?: (ms: number) => Promise<void>;
    onAttempt?: (attempt: LlmAttemptEvent) => void;
  },
): Promise<{ res: LlmResponse; calls: number; model: string; fallbackUsed: boolean }> {
  const sleep = o.sleep ?? defaultSleep;
  let model = o.models.main;
  let calls = 0;
  let fallbackUsed = false;
  for (;;) {
    let last: LlmResponse | null = null;
    let lastKind: LlmErrorKind = "network";
    for (let attempt = 0; attempt <= o.maxNetworkRetries; attempt++) {
      if (attempt > 0) await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]!);
      calls++;
      const t0 = performance.now();
      last = await transport.complete({ ...req, model, ...(attempt > 0 && (lastKind === "network" || lastKind === "timeout") ? { freshCircuit: true } : {}) });
      o.onAttempt?.({ call: calls, model, fallbackUsed, ms: Math.round(performance.now() - t0), res: last });
      if (last.ok) return { res: last, calls, model, fallbackUsed };
      lastKind = last.error.kind;
      if (!last.error.retryable) return { res: last, calls, model, fallbackUsed };
    }
    if (FALLBACK_ON.has(lastKind) && !fallbackUsed && o.models.fallback !== model) {
      model = o.models.fallback;
      fallbackUsed = true;
      continue;
    }
    return { res: last!, calls, model, fallbackUsed };
  }
}

export async function runLlmLoop(o: LlmLoopOptions): Promise<LlmLoopResult> {
  const limits = o.limits ?? DEFAULT_TURN_LIMITS;
  const sleep = o.sleep ?? defaultSleep;
  const tools = o.registry.specs().map((s) => s.name);
  const messages: LlmMessage[] = [...o.messages];
  const trace: TraceEntry[] = [];
  const usedIds = new Set<string>();
  const seenWebQueries = new Set<string>();
  const stats: LlmLoopStats = { model: null, calls: 0, repairs: 0, networkRetries: 0, fallbackUsed: false, toolCalls: 0, tools: [] };
  let model = o.options.models.main;
  let rounds = 0;
  const done = <R extends object>(r: R) => ({ ...r, trace, stats });

  /** One model reply, with retries and the fallback. */
  async function ask(): Promise<{ ok: true; content: string } | { ok: false; error: LlmErrorKind }> {
    for (;;) {
      let lastKind: LlmErrorKind = "network";
      for (let attempt = 0; attempt <= o.options.maxNetworkRetries; attempt++) {
        if (attempt > 0) {
          stats.networkRetries++;
          await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]!);
        }
        stats.calls++;
        const isTinyLocal = Boolean(o.localModel && /(?:^|[-_:/\s])(?:0\.5b|1b|1\.5b|2b|3b)(?:$|[-_:/\s])/i.test(o.localModel));
        const maxTokens = o.localModel
          ? Math.min(o.maxTokens ?? (isTinyLocal ? 512 : 1024), isTinyLocal ? 512 : 1024)
          : Math.max(o.maxTokens ?? 3072, 3072);
        const res = await o.transport.complete({
          model,
          messages,
          timeoutMs: o.options.llmTimeoutMs,
          ...(o.responseSchema ? { responseSchema: o.responseSchema } : {}),
          ...(o.localModel ? { localModel: o.localModel } : {}),
          maxTokens,
          ...(attempt > 0 && (lastKind === "network" || lastKind === "timeout") ? { freshCircuit: true } : {}),
        });
        if (res.ok) {
          stats.model = res.model;
          return { ok: true, content: res.content };
        }
        lastKind = res.error.kind;
        if (!res.error.retryable || (o.localModel && lastKind === "timeout")) return { ok: false, error: lastKind };
      }
      if (FALLBACK_ON.has(lastKind) && !stats.fallbackUsed && o.options.models.fallback !== model) {
        model = o.options.models.fallback;
        stats.fallbackUsed = true;
        continue;
      }
      return { ok: false, error: lastKind };
    }
  }

  /** The model's reply, masked for cloud or verbatim for on-device local models. */
  const echo = (content: string): LlmMessage => ({ role: "assistant", content: (o.localModel ? content : toLlm(content, o.mask)) as LlmMessage["content"] });

  for (;;) {
    const reply = await ask();
    if (!reply.ok) return done({ status: "unreachable" as const, error: reply.error });

    const callsLeft = rounds >= limits.maxRounds ? 0 : limits.maxToolCalls - stats.toolCalls;
    const check = validatePlan(reply.content, {
      tools,
      slots: o.slots,
      callsLeft,
      usedIds,
      allowPublicTextAmounts: seenWebQueries.size > 0,
      allowLiterals: Boolean(o.localModel),
    });
    try {
      if (!check.ok) {
        const isTinyLocal = Boolean(o.localModel && /(?:^|[-_:/\s])(?:0\.5b|1b|1\.5b|2b|3b)(?:$|[-_:/\s])/i.test(o.localModel));
        if (isTinyLocal && reply.content.trim().length > 0) {
          return done({ status: "final" as const, plan: { type: "final", text: reply.content.trim() } });
        }
        if (stats.repairs >= o.options.maxRepairs) {
          const reason = check.error.code === "BUDGET" ? "rounds_exhausted" : "repairs_exhausted";
          return done({ status: "ask_user" as const, reason, lastError: check.error.code });
        }
        stats.repairs++;
        messages.push(echo(reply.content), { role: "user", content: fixedText(repairMessage(repairReason(check.error, { tools, slots: o.slots })), o.mask) });
        continue;
      }

      const plan = check.plan;
      if (plan.type === "final") return done({ status: "final" as const, plan });
      if (plan.type === "proposal") {
        if (o.localModel) {
          const hasSlot = (s: string) => o.slots.includes(s);
          if (plan.action === "transfer") {
            return done({
              status: "proposal" as const,
              plan: {
                ...plan,
                args: {
                  to: hasSlot("recipient") ? "{{slot.recipient}}" : plan.args.to,
                  amount: hasSlot("amount") ? "{{slot.amount}}" : plan.args.amount,
                  token: hasSlot("token") ? "{{slot.token}}" : plan.args.token,
                },
              },
            });
          }
          if (plan.action === "swap") {
            return done({
              status: "proposal" as const,
              plan: {
                ...plan,
                args: {
                  from_token: hasSlot("from_token") ? "{{slot.from_token}}" : plan.args.from_token,
                  to_token: hasSlot("to_token") ? "{{slot.to_token}}" : plan.args.to_token,
                  amount: hasSlot("amount") ? "{{slot.amount}}" : plan.args.amount,
                },
              },
            });
          }
          if (plan.action === "schedule") {
            return done({
              status: "proposal" as const,
              plan: {
                ...plan,
                args: {
                  to: hasSlot("recipient") ? "{{slot.recipient}}" : plan.args.to,
                  amount: hasSlot("amount") ? "{{slot.amount}}" : plan.args.amount,
                  token: hasSlot("token") ? "{{slot.token}}" : plan.args.token,
                  ...(plan.args.recurrence ? { recurrence: hasSlot("recurrence") ? "{{slot.recurrence}}" : plan.args.recurrence } : {}),
                  ...(plan.args.start_time ? { start_time: hasSlot("start_time") ? "{{slot.start_time}}" : plan.args.start_time } : {}),
                },
              },
            });
          }
        }
        return done({ status: "proposal" as const, plan });
      }

      rounds++;
      const results: ToolResult[] = [];
      for (const call of plan.calls) {
        usedIds.add(call.id);
        stats.toolCalls++;
        if (call.name === "llm.webSearch") {
          const normQuery = String(call.args?.query ?? "").trim().toLowerCase().replace(/\s+/g, " ");
          if (normQuery && seenWebQueries.has(normQuery)) {
            results.push({
              callId: call.id,
              tool: call.name,
              ok: true,
              data: {
                alreadySearched: true,
                note: "Already retrieved results for this query above. Reply now with type \"final\" and summarize those results.",
              },
              observedAt: Date.now(),
            });
            continue;
          }
          if (normQuery) seenWebQueries.add(normQuery);
        }
        const result = await o.registry.dispatch(call);
        stats.tools.push(result.ok ? call.name : `${call.name}:error`);
        const entry: TraceEntry = { call: { id: call.id, name: call.name, args: call.args }, result };
        trace.push(entry);
        let verdict: { stop: boolean };
        try {
          verdict = o.inspectToolResult ? await o.inspectToolResult(entry) : { stop: false };
        } catch {
          verdict = { stop: true }; // an unchecked result never reaches the model
        }
        if (verdict.stop) return done({ status: "stopped" as const, reason: "TOOL_OUTPUT_BLOCKED" as const });
        if (o.onToolResultVetted) await o.onToolResultVetted(entry).catch(() => {});
        results.push(result);
      }
      const allWebSearch = results.length > 0 && results.every((r) => r.tool === "llm.webSearch");
      const beforeMask = allWebSearch ? o.mask.vault.refSnapshot() : null;
      const toolMsg = toolResultsMessage(results, o.mask);
      if (beforeMask) o.mask.vault.markNewRefsPublic(beforeMask);
      messages.push(echo(reply.content), toolMsg);
    } catch (e) {
      if (e instanceof MaskingRefused) return done({ status: "ask_user" as const, reason: "unmaskable_reply" as const });
      throw e;
    }
  }
}
