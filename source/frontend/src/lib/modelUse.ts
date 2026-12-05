/**
 * Which model answered each call of a chat turn, as the sidecar tagged its reply (`via`, backend/src/llm/service.ts):
 * the reply's footer says it ("paid by"), in dev builds the trace explains where the time went, and "What left this
 * device" shows the masked messages the requests carried. Collected on the main thread, where every model call of the
 * agent passes (lib/llmChoice.ts withProviderChoice); one turn at a time. Session totals feed the AI balance chip.
 * Nothing here is ever sent anywhere, and the chat keeps it in memory only.
 */
import { create } from "zustand";
import type { LlmRequestWire, LlmResponse, LlmVia } from "@paws/core/schemas/harness";

export interface ModelUse {
  route: LlmVia["route"];
  model: string;
  latencyMs: number;
  chargeGwei?: number;
  timings?: NonNullable<LlmVia["timings"]>;
  promptTokens?: number;
  completionTokens?: number;
}

/** One message a request carried out of this computer: already masked by the pipeline (toLlm). `delivered`: a reply
 *  came back for it; a failed call may have stopped before anything was sent (unpaid, Tor, attestation), or not. */
export interface SentMessage {
  role: "user" | "assistant";
  text: string;
  delivered: boolean;
}

/** Per message and per turn, so a long tool result can't fill the screen. */
const MAX_SENT_CHARS = 2_000;
const MAX_SENT = 12;

let uses: ModelUse[] = [];
let sent: SentMessage[] = [];

/** This app session's paid replies on the zkAPI note (the receipts' charges; connection fees and heartbeats are
 *  settled separately and show in the balance). */
export const useSessionSpend = create<{ replies: number; gwei: number }>()(() => ({ replies: 0, gwei: 0 }));

/**
 * One call: what it sent (unless it never left this computer: a local model, or the sidecar's last scan refused it)
 * and, when answered, who answered.
 */
export function recordModelUse(req: Pick<LlmRequestWire, "messages">, res: LlmResponse, local: boolean): void {
  const leftDevice = !local && (res.ok ? res.via?.route !== "local" : res.error.kind !== "refused_unmasked");
  if (leftDevice) {
    for (const m of req.messages) {
      if (m.role === "system") continue;
      const text = m.content.slice(0, MAX_SENT_CHARS);
      const seen = sent.find((s) => s.role === m.role && s.text === text);
      if (seen) seen.delivered ||= res.ok;
      else if (sent.length < MAX_SENT) sent.push({ role: m.role, text, delivered: res.ok });
    }
  }
  if (!res.ok || !res.via) return;
  if (res.via.route === "node" && res.via.chargeGwei !== undefined) {
    const add = res.via.chargeGwei;
    useSessionSpend.setState((s) => ({ replies: s.replies + 1, gwei: s.gwei + add }));
  }
  uses.push({
    route: res.via.route,
    model: res.model,
    latencyMs: res.latencyMs,
    ...(res.via.chargeGwei !== undefined ? { chargeGwei: res.via.chargeGwei } : {}),
    ...(res.via.timings ? { timings: res.via.timings } : {}),
    ...(res.usage ? { promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens } : {}),
  });
}

/** A turn starts: what an earlier (paused) turn left is dropped. */
export function startTurn(): void {
  uses = [];
  sent = [];
}

/** The turn's calls, in order, and what they sent; both start empty again. */
export function takeTurn(): { calls: ModelUse[]; sent: SentMessage[] } {
  const out = { calls: uses, sent };
  uses = [];
  sent = [];
  return out;
}

const ROUTE: Record<ModelUse["route"], string> = {
  node: "NEAR AI through the PAWS node, paid with your zkAPI note",
  near_key: "NEAR AI with your own key (NEAR sees your account)",
  openrouter: "OpenRouter with your key (not attested)",
  local: "a model on this computer",
};

/**
 * The reply's footer: who answered and what the note paid, or that no model was asked (a reply built by code on this
 * device). Null for an error with no answer: there is nothing to attribute.
 */
export function answeredByLine(calls: readonly ModelUse[], replyIsError: boolean): string | null {
  if (calls.length === 0) return replyIsError ? null : "Answered on this device: no AI model saw this message";
  const routes = [...new Set(calls.map((c) => c.route))];
  const parts = routes.map((r) => {
    const mine = calls.filter((c) => c.route === r);
    const charge = mine.reduce((s, c) => s + (c.chargeGwei ?? 0), 0);
    const name = r === "local" ? `${ROUTE.local} (${mine[0]?.model ?? "?"})` : ROUTE[r];
    return r === "node" && charge > 0 ? `${name} · ${charge} gwei` : name;
  });
  const n = calls.length > 1 ? ` · ${calls.length} model calls` : "";
  return `Answered by ${parts.join(" + ")}${n}`;
}

const s = (ms = 0) => `${(ms / 1000).toFixed(1)} s`;

/** DEV ONLY: one line per call, in words: the route, where its time went, what it cost. TODO(frontend): remove. */
export function explainCalls(calls: readonly ModelUse[]): string[] {
  return calls.map((c, i) => {
    const head = `Call ${i + 1}: ${c.route === "local" ? `${ROUTE.local} (${c.model})` : `${ROUTE[c.route]} · ${c.model}`} · ${s(c.latencyMs)}`;
    const tokens = c.promptTokens !== undefined ? ` · ${c.promptTokens} tokens in, ${c.completionTokens ?? 0} out` : "";
    const t = c.timings;
    if (c.route !== "node" || !t) return head + tokens;
    const setup = (t.armMs ?? 0) > 1_000 ? `a new connection: 2PC-TLS setup ${s(t.armMs)}` : "on the open connection (no setup)";
    const waited = t.connectMs > 1_000 ? ` · waited ${s(t.connectMs)} for a connection being opened` : "";
    const attest = t.attestMs > 1_000 ? ` · attestation ${s(t.attestMs)}` : "";
    const gen = t.ttftMs !== undefined && t.streamMs !== undefined ? ` · first data ${s(t.ttftMs)}, generation ${s(t.streamMs - t.ttftMs)}` : "";
    const charge = c.chargeGwei !== undefined ? ` · ${c.chargeGwei} gwei on the node's signed receipt` : "";
    return `${head}${tokens} · ${setup}${waited}${attest}${gen} · signature ${s(t.signatureMs)} (NEAR's signature over our request and reply, verified with the attested model key)${charge}`;
  });
}
