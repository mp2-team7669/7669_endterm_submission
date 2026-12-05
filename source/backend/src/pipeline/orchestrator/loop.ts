/**
 * One user message -> model -> tools -> model ... -> final answer.
 *
 *   each round:
 *     1. ask the model (messages + tool specs) ...... MODEL_ERROR / BAD_MODEL_REPLY
 *     2. "final" or "proposal" (a send/swap for the decider) -> done
 *     3. "tool_calls" -> check the call budget ...... MAX_TOOL_CALLS (nothing in that batch runs)
 *     4. run each call through the registry, one at a time
 *     5. optional inspectToolResult (e.g. Prompt Guard) on each result, before the model sees it
 *        -> stop ..................................... TOOL_OUTPUT_BLOCKED (rest of the batch doesn't run)
 *     6. results go back to the model as tool messages
 *   out of rounds .................................... MAX_ROUNDS
 *
 * The loop never throws. Every tool call and result is kept in `trace` so the UI can show what
 * the agent did. Only tools in the registry can run; today those are read-only.
 */
import type { ToolResult } from "../../schemas/tools";
import { cleanMessage, type ToolRegistry } from "../../tools/registry";
import { ModelReply, type ChatMessage, type ModelClient } from "../planner/model";
import type { ActionProposal } from "./decider";

export interface TurnLimits {
  maxRounds: number;
  maxToolCalls: number;
}
export const DEFAULT_TURN_LIMITS: TurnLimits = { maxRounds: 4, maxToolCalls: 8 };

export interface TraceEntry {
  call: { id: string; name: string; args: unknown };
  result: ToolResult;
}

export type StopReason = "MAX_ROUNDS" | "MAX_TOOL_CALLS" | "MODEL_ERROR" | "BAD_MODEL_REPLY" | "TOOL_OUTPUT_BLOCKED";

/**
 * Checks one tool result before the model sees it. `stop: true` ends the turn.
 * If it throws, the turn also stops (fail closed): an unchecked result never reaches the model.
 */
export type ToolResultInspector = (entry: TraceEntry) => Promise<{ stop: boolean; message?: string }>;

export type TurnResult =
  | { status: "answered"; text: string; proposal?: ActionProposal; trace: TraceEntry[] }
  | { status: "stopped"; reason: StopReason; message: string; trace: TraceEntry[] };

export async function runTurn(opts: {
  model: ModelClient;
  registry: ToolRegistry;
  messages: readonly ChatMessage[];
  limits?: TurnLimits;
  inspectToolResult?: ToolResultInspector;
}): Promise<TurnResult> {
  const limits = opts.limits ?? DEFAULT_TURN_LIMITS;
  const specs = opts.registry.specs();
  const messages: ChatMessage[] = [...opts.messages];
  const trace: TraceEntry[] = [];
  const stop = (reason: StopReason, message: string): TurnResult => ({ status: "stopped", reason, message: cleanMessage(message), trace });

  for (let round = 0; round < limits.maxRounds; round++) {
    let raw: unknown;
    try {
      raw = await opts.model.next(messages, specs);
    } catch (e) {
      return stop("MODEL_ERROR", e instanceof Error ? e.message : String(e));
    }
    const reply = ModelReply.safeParse(raw);
    if (!reply.success) return stop("BAD_MODEL_REPLY", "The model's reply was not in the expected format.");
    if (reply.data.type === "final") return { status: "answered", text: reply.data.text, trace };
    if (reply.data.type === "proposal") return { status: "answered", text: reply.data.text ?? "", proposal: reply.data.proposal, trace };

    const calls = reply.data.calls;
    if (new Set(calls.map((c) => c.id)).size !== calls.length) return stop("BAD_MODEL_REPLY", "The model reused a tool call id.");
    if (trace.length + calls.length > limits.maxToolCalls) {
      return stop("MAX_TOOL_CALLS", `Stopped: more than ${limits.maxToolCalls} tool calls for one message.`);
    }

    messages.push({ role: "assistant", content: reply.data.text ?? "", toolCalls: calls });
    for (const call of calls) {
      const result = await opts.registry.dispatch(call);
      const entry = { call, result };
      trace.push(entry);
      if (opts.inspectToolResult) {
        let verdict: { stop: boolean; message?: string };
        try {
          verdict = await opts.inspectToolResult(entry);
        } catch (e) {
          return stop("TOOL_OUTPUT_BLOCKED", `Could not check a tool result: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (verdict.stop) return stop("TOOL_OUTPUT_BLOCKED", verdict.message ?? `The output of ${call.name} was flagged.`);
      }
      messages.push({ role: "tool", callId: call.id, result });
    }
  }
  return stop("MAX_ROUNDS", `Stopped: no final answer after ${limits.maxRounds} model rounds.`);
}
