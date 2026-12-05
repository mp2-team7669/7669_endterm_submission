/**
 * The chat's only door to the agent worker (lib/agentClient.ts), which runs the app agent
 * (createAppAgentV2: the harness pipeline plus contacts, session memory, safety settings and saved
 * preferences). Sends one message, checks the reply against the agent's schema, and turns it into
 * a chat message (fromAgent.ts). Also: the worker's chat session, "New chat", and saved settings
 * that arrive after their reply.
 *
 * In the browser preview (no Tauri, so no sidecar) replies come from mockReplies.ts, marked as demo.
 */
import * as Comlink from "comlink";
import { isTauri } from "@tauri-apps/api/core";
import type { AppPrefEvent } from "@paws/core/pipeline/harness/app";
import { fallbackNote, HarnessResponse } from "@paws/core/schemas/harness";
import { agent } from "@/lib/agentClient";
import type { WorkerTurn } from "@/workers/agent.worker";
import type { DevTraceEntry } from "@/workers/devStages";
import { getLlmStatus, native } from "@/lib/backend";
import { heldReplyText, useCreditsStore } from "@/features/credits";
import { applySafetyLoosen, noteAiReply, safetyLoosen, safetyLoosenLabel, type SafetyLoosen } from "@/features/settings";
import { onBackendEvent } from "@/lib/backendEvents";
import { useAssistantStore } from "@/store/assistantStore";
import { answeredByLine, explainCalls, startTurn, takeTurn } from "@/lib/modelUse";
import { fromAgent } from "./fromAgent";
import { lateNote } from "./lateNote";
import { demoReply } from "./mockReplies";
import type { MittensContent } from "./types";
import { DEV_STEPS } from "@/lib/devSteps";

/** The real wallet and account the message is about. Never set for the demo (mock) accounts. */
export interface AgentContext {
  wallet: string;
  from: string;
}

const failed = (text: string): MittensContent => ({ kind: "error", text, retryable: true, warnings: [], unchecked: [], demo: false, notes: [] });

/** The worker's current chat session (the preview has none: demo replies keep no state). */
export async function currentSession(): Promise<string> {
  return isTauri() ? agent.sessionId() : "demo";
}

/** Ends the chat in the worker (its pending request, memory and questions) and returns the new session. */
export async function newSession(): Promise<string> {
  return isTauri() ? agent.newChat() : "demo";
}

/** `confirmedNotPhrase`: the user pressed "send it anyway" on a message held as a possible recovery phrase. */
/** `attachment`: an invoice picked with the Attach button; only Rust's handle goes with the message. */
const NO_FUNDS_TEXT = "Your AI balance is empty and no AI key is set. Add funds to your AI balance, or add your own AI key.";
/** Phone: no AI balance or local models there, so with neither key nothing can answer. */
const NO_KEY_TEXT = "Mittens needs an AI key to answer. Add a NEAR AI or OpenRouter API key in Settings.";
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

export async function askMittens(sessionId: string, text: string, ctx: AgentContext | null, opts: { confirmedNotPhrase?: boolean; attachment?: { handle: string } } = {}): Promise<MittensContent | null> {
  if (!isTauri()) return demoReply(text);
  const { runtime, localModel } = useAssistantStore.getState();
  const activeLocal = runtime === "local" && localModel ? localModel : undefined;
  let turn: WorkerTurn | null;
  const sentAt = Date.now();
  startTurn();
  try {
    turn = await agent.handleMessage({
      sessionId,
      text,
      ...(ctx ? { ctx } : {}),
      ...(opts.confirmedNotPhrase ? { confirmedNotPhrase: true } : {}),
      ...(opts.attachment ? { attachment: opts.attachment } : {}),
      ...(activeLocal ? { localModel: activeLocal } : {}),
    });
  } catch {
    return failed("Mittens stopped working on that. Try again.");
  }
  if (!turn) return null;
  const response = HarnessResponse.safeParse(turn.response);
  const notesOk = Array.isArray(turn.notes) && turn.notes.every((n) => typeof n === "string");
  if (!response.success || !notesOk) {
    if (DEV_STEPS) {
      const detail = response.success
        ? `notes invalid`
        : response.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      console.error("[chat] invalid HarnessResponse", detail, turn.response);
      return failed(`Mittens sent a reply the app couldn't read (${detail}). Try again.`);
    }
    return failed("Mittens sent a reply the app couldn't read. Try again.");
  }
  let content = fromAgent({ ...turn, response: response.data }, ctx);
  if (content.kind === "error" && response.data.kind === "error" && response.data.code === "llm_unreachable") {
    const llm = await getLlmStatus().catch(() => null);
    const rule = response.data.audit.rule;
    // NEAR AI · zkAPI picked and the balance exists but can't pay now: say why (a settlement the AI service owes, a
    // withdrawal under way…), not "empty" or "try again in a minute".
    const { runtime, cloudModel } = useAssistantStore.getState();
    if (runtime === "cloud" && cloudModel === "near") await useCreditsStore.getState().refresh();
    const balance = runtime === "cloud" && cloudModel === "near" ? useCreditsStore.getState().state : null;
    const held = balance && heldReplyText(balance);
    if (PHONE && llm && !llm.nearKeyConfigured && !llm.openRouterKeyConfigured) {
      content = { ...content, text: NO_KEY_TEXT, retryable: false };
    } else if (balance && held) {
      // A settlement or the AI service may come back by itself; a withdrawal or a withheld balance won't.
      content = { ...content, text: held, retryable: balance.kind === "settling" || balance.kind === "unreachable", heldBalance: true };
    } else if (llm && !llm.nearKeyConfigured && !llm.openRouterKeyConfigured && (rule === "llm.quota" || rule === "llm.unavailable")) {
      // The AI balance is empty (or there is none) and the user has no key of their own: say what to do, not "try again".
      content = { ...content, text: NO_FUNDS_TEXT, retryable: false, noFunds: true };
    } else if (llm && !llm.openRouterKeyConfigured) {
      content = {
        ...content,
        text: "NEAR AI is down. Set your OpenRouter API key in Settings to use the fallback.",
      };
    }
  }
  // OpenRouter answered in NEAR AI's place during this turn: say so with the reply.
  const fallback = (await getLlmStatus().catch(() => null))?.fallback;
  if (fallback && fallback.at >= sentAt) content = { ...content, notes: [...content.notes, fallbackNote(fallback)] };
  noteAiReply(); // the AI balance in Settings may have moved
  const { calls, sent } = takeTurn();
  const answeredBy = answeredByLine(calls, content.kind === "error");
  if (answeredBy) content = { ...content, answeredBy };
  if (sent.length > 0) content = { ...content, sentToModel: sent };
  // DEV ONLY: the agent's steps, shown above the reply, closed by how the model was reached. TODO(frontend): remove.
  const trace = DEV_STEPS ? devTrace(turn.devTrace) : null;
  if (!trace) return content;
  const lines = explainCalls(calls);
  const route: DevTraceEntry = {
    label: "Model route: who answered, and where the time went",
    ms: calls.reduce((t, c) => t + c.latencyMs, 0) || null,
    input: null,
    output: lines.length ? lines.join("\n") : "No model call: this reply was built by code on this device.",
    failed: false,
    category: "llm",
    status: "ok",
    summary: answeredBy ?? "no answer",
  };
  return { ...content, devTrace: [...trace, route] };
}

/** DEV ONLY: the worker's trace, if it has the expected shape. TODO(frontend): remove. */
function devTrace(v: unknown): DevTraceEntry[] | null {
  const isEntry = (e: unknown): e is DevTraceEntry => typeof e === "object" && e !== null && typeof Reflect.get(e, "label") === "string" && typeof Reflect.get(e, "output") === "string";
  return Array.isArray(v) && v.every(isEntry) ? v : null;
}

/** Pauses/aborts the active turn in the worker and returns any partial dev trace recorded so far. */
export async function pauseMittens(): Promise<DevTraceEntry[]> {
  if (!isTauri()) return [];
  try {
    const raw = await agent.cancel();
    return (DEV_STEPS ? devTrace(raw) : null) ?? [];
  } catch {
    return [];
  }
}

/**
 * DEV ONLY: calls `onStage` with the step the agent is on ("Prompt Guard: checking your message",
 * "Asking the model"…), null when it's done. Nothing in a production build.
 * TODO(frontend): remove with workers/devStages.ts.
 */
export function onAgentStage(onStage: (stage: string | null) => void): void {
  if (!isTauri() || !DEV_STEPS) return;
  // A dev-only extra: whatever goes wrong here must never stop a message from being sent.
  void (async () => agent.onStage(Comlink.proxy(onStage)))().catch(() => {});
  if (typeof window !== "undefined") {
    void onBackendEvent("llm-fallback", (data) => {
      const nearKey = typeof data === "object" && data !== null && "provider" in data && data.provider === "near_key";
      onStage(nearKey ? "The PAWS node can't answer, so using your NEAR AI key" : "NEAR AI is unreachable, so going to OpenRouter");
    });
  }
}

export function onAgentTrace(onTrace: (entries: DevTraceEntry[]) => void): void {
  if (!isTauri() || !DEV_STEPS) return;
  void (async () => agent.onTrace(Comlink.proxy(onTrace)))().catch(() => {});
}

/** A contact card from the agent (goal contact-approval), checked before the UI shows it. */
export interface ContactCardEvent {
  cardId: string;
  name: string;
  address: string;
  warning: string | null;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/u;

/** The agent's `contact_pending` event as a card, or null if it isn't one or has an unexpected shape. */
export function contactCard(e: AppPrefEvent): ContactCardEvent | null {
  if (e.type !== "contact_pending") return null;
  const { id, name, address, warning } = e.item;
  if (typeof id !== "string" || !id || typeof name !== "string" || typeof address !== "string" || !ADDRESS.test(address)) return null;
  return { cardId: id, name, address, warning: typeof warning === "string" && warning ? warning : null };
}

/**
 * A safety card from the agent: a warning made less strict, waiting for Confirm (SG-10). Each option's values
 * are checked and labelled here, by code; the agent's own text is not shown. Several → pick one.
 */
export interface SafetyCardEvent {
  cardId: string;
  changes: SafetyLoosen[];
  options: string[];
}

/** The agent's `safety_pending` event as a card, or null if it isn't one or any option isn't a loosening. */
export function safetyCard(e: AppPrefEvent): SafetyCardEvent | null {
  if (e.type !== "safety_pending") return null;
  const { id, options } = e.item;
  const changes = Array.isArray(options) ? options.map(safetyLoosen) : [];
  if (typeof id !== "string" || !id || changes.length === 0 || !changes.every((c): c is SafetyLoosen => c !== null)) return null;
  return { cardId: id, changes, options: changes.map(safetyLoosenLabel) };
}

/** A price-alert card from the agent (goal 261130-price-alerts): one fixed line, waiting for Confirm. */
export interface AlertCardEvent {
  cardId: string;
  label: string;
}

/** The agent's `alert_pending` event as a card, or null if it isn't one or has an unexpected shape. */
export function alertCard(e: AppPrefEvent): AlertCardEvent | null {
  if (e.type !== "alert_pending") return null;
  const { id, label } = e.item;
  return typeof id === "string" && id !== "" && typeof label === "string" && label !== "" && label.length <= 200 ? { cardId: id, label } : null;
}

/** A token-list card from the agent: one fixed line, waiting for Confirm. */
export interface TokenCardEvent {
  cardId: string;
  label: string;
}

/** The agent's `token_pending` event as a card, or null if unexpected shape. */
export function tokenCard(e: AppPrefEvent): TokenCardEvent | null {
  if (e.type !== "token_pending") return null;
  const { id, label } = e.item;
  return typeof id === "string" && id !== "" && typeof label === "string" && label !== "" && label.length <= 200 ? { cardId: id, label } : null;
}

/** A spending-limit card from the agent: the change, to be saved with the PIN through Rust (never through the agent). */
export interface LimitCardEvent {
  cardId: string;
  wallet: string;
  fromEth: string;
  toEth: string;
  toWei: string;
  bigRaise: boolean;
}

const ETH_TEXT = /^\d{1,40}(?:\.\d{1,18})?$/u;

/** The agent's `limit_pending` event as a card, or null if it isn't one or has an unexpected shape. */
export function limitCard(e: AppPrefEvent): LimitCardEvent | null {
  if (e.type !== "limit_pending") return null;
  const { id, wallet, fromEth, toEth, toWei, bigRaise } = e.item;
  const ok =
    typeof id === "string" && id !== "" &&
    typeof wallet === "string" && wallet !== "" && wallet.length <= 64 &&
    typeof fromEth === "string" && ETH_TEXT.test(fromEth) &&
    typeof toEth === "string" && ETH_TEXT.test(toEth) &&
    typeof toWei === "string" && /^[1-9]\d{0,77}$/u.test(toWei) &&
    typeof bigRaise === "boolean";
  return ok ? { cardId: id, wallet, fromEth, toEth, toWei, bigRaise } : null;
}

/**
 * The wallet's new per-transaction limit, signed by Rust with the wallet's key opened with `pin`
 * (commands/signing.rs wallet_policy_set). Called from the card's PIN dialog only; throws Rust's message.
 * A raise also needs the device `password`: Rust refuses it with the PIN alone.
 */
export async function setSpendingLimit(wallet: string, maxPerTxWei: string, pin: string, password?: string): Promise<void> {
  await native("wallet_policy_set", { wallet, maxPerTxWei, pin, ...(password ? { password } : {}) });
}

/**
 * Calls `onNote` with the fixed lines that arrive after their reply was shown: a setting saved late
 * ("Saved: amounts in INR."), or a late background job's safety-setting and contact lines (lateNote.ts).
 * Calls `onCard` with each contact waiting for approval (goal contact-approval). One listener for both.
 */
export function onLateSavedSetting(
  onNote: (text: string) => void,
  onCard?: (card: ContactCardEvent) => void,
  onSafetyCard?: (card: SafetyCardEvent) => void,
  onLimitCard?: (card: LimitCardEvent) => void,
  onAlertCard?: (card: AlertCardEvent) => void,
  onTokenCard?: (card: TokenCardEvent) => void,
): void {
  if (!isTauri()) return;
  const listener = (e: AppPrefEvent) => {
    const note = lateNote(e);
    if (note) onNote(note);
    const card = onCard ? contactCard(e) : null;
    if (card) onCard?.(card);
    const safety = onSafetyCard ? safetyCard(e) : null;
    if (safety) onSafetyCard?.(safety);
    const limit = onLimitCard ? limitCard(e) : null;
    if (limit) onLimitCard?.(limit);
    const alert = onAlertCard ? alertCard(e) : null;
    if (alert) onAlertCard?.(alert);
    const token = onTokenCard ? tokenCard(e) : null;
    if (token) onTokenCard?.(token);
  };
  void Promise.resolve(agent.onPreferenceEvent(Comlink.proxy(listener))).catch(() => {});
}

const SAVE_FAILED = "Saving didn't work, so nothing was saved. Ask again to save the contact.";

/** Save on a contact card: the agent checks everything again and answers with a fixed line. */
export async function saveContactCard(cardId: string, name: string): Promise<{ ok: boolean; line: string }> {
  try {
    const r = await agent.confirmContact(cardId, name);
    return typeof r?.ok === "boolean" && typeof r.line === "string" ? r : { ok: false, line: SAVE_FAILED };
  } catch {
    return { ok: false, line: SAVE_FAILED };
  }
}

/** Don't save on a contact card. */
export async function dismissContactCard(cardId: string): Promise<void> {
  try {
    await agent.dismissContact(cardId);
  } catch {
    // the card is closed in the UI either way; the agent drops it on expiry or a new chat
  }
}

const CONFIRM_FAILED = "That didn't work, so nothing changed. Ask again to change the warning.";

/**
 * Confirm on a safety card, with the picked option: saved here, as "settings", if the setting still has the
 * value the card showed (SG-10: the agent can't loosen anything itself). The agent's card is then dropped.
 */
export async function confirmSafetyCard(cardId: string, change: SafetyLoosen): Promise<{ ok: boolean; line: string }> {
  try {
    return await applySafetyLoosen(change);
  } catch {
    return { ok: false, line: CONFIRM_FAILED };
  } finally {
    await dismissSafetyCard(cardId);
  }
}

const ALERT_FAILED = "That didn't work, so nothing changed.";

/** Confirm on a price-alert card: the agent checks the values again, then Rust saves; a fixed line either way. */
export async function confirmAlertCard(cardId: string): Promise<{ ok: boolean; line: string }> {
  try {
    const r = await agent.confirmAlert(cardId);
    return typeof r?.ok === "boolean" && typeof r.line === "string" ? r : { ok: false, line: ALERT_FAILED };
  } catch {
    return { ok: false, line: ALERT_FAILED };
  }
}

/** Cancel on a price-alert card. */
export async function dismissAlertCard(cardId: string): Promise<void> {
  try {
    await agent.dismissAlert(cardId);
  } catch {
    // the card is closed in the UI either way; the agent drops it on expiry or a new chat
  }
}

/** Confirm on a token-list card: re-checks and updates Rust followed/unlisted storage. */
export async function confirmTokenCard(cardId: string): Promise<{ ok: boolean; line: string }> {
  try {
    const r = await agent.confirmToken(cardId);
    return typeof r?.ok === "boolean" && typeof r.line === "string" ? r : { ok: false, line: ALERT_FAILED };
  } catch {
    return { ok: false, line: ALERT_FAILED };
  }
}

/** Cancel on a token-list card. */
export async function dismissTokenCard(cardId: string): Promise<void> {
  try {
    await agent.dismissToken(cardId);
  } catch {
    // dropped on expiry or new chat
  }
}

/** Cancel on a safety card. */
export async function dismissSafetyCard(cardId: string): Promise<void> {
  try {
    await agent.dismissSafety(cardId);
  } catch {
    // the card is closed in the UI either way; the agent drops it on expiry or a new chat
  }
}

/** A payment from an invoice was broadcast: the invoice becomes pending (spec document-attachments §9.5). */
export async function markDocumentBroadcast(sessionId: string, docId: string, txHash: string): Promise<void> {
  if (isTauri()) await agent.markDocumentBroadcast(sessionId, docId, txHash).catch(() => {});
}

/**
 * watchTx's final state for that payment: confirmed → paid; failed / dropped → back to active with a warning;
 * unknown (its nonce was used by a transaction PAWS couldn't identify) → "pay this" asks first.
 */
export async function markDocumentOutcome(sessionId: string, docId: string, outcome: "confirmed" | "dropped" | "failed" | "unknown"): Promise<void> {
  if (isTauri()) await agent.markDocumentOutcome(sessionId, docId, outcome).catch(() => {});
}

/** Dismiss on a document card: the harness and Rust drop the invoice. */
export async function dismissDocument(sessionId: string, docId: string): Promise<void> {
  if (isTauri()) await agent.dismissDocument(sessionId, docId).catch(() => {});
}
