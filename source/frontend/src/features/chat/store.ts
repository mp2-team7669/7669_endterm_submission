/**
 * The conversation with Mittens, shared by every screen's chat panel so it stays as you move
 * between pages. In memory only: no transcript is saved anywhere.
 *
 * The agent worker owns the chat session (its pending request, session memory and preference
 * questions): the first message asks it for the session id, and "New chat" asks it for a new one.
 * A setting saved after its reply was shown arrives later as a note of its own.
 * A sent transaction is followed until the network settles it (spinner → tick or cross).
 */
import { create } from "zustand";
import type { CreatedPaymentRequest } from "@/features/actions/paymentRequest";
import { useLlmFallbackStore } from "@/store/llmFallbackStore";
import { useWebSearchStore } from "@/store/webSearchStore";
import { followTx, type SignResult } from "@/features/approval";
import { explorerTxUrl } from "@/lib/chains";
import { dismissPicked, pickDocument, takeDroppedDocument } from "@/lib/documents";
import { documentLine } from "./documentLines";
import { dismissDocument, markDocumentBroadcast, markDocumentOutcome } from "./api";
import type { PickedCard } from "@/lib/documents";
import { askMittens, confirmAlertCard, dismissAlertCard, confirmTokenCard, dismissTokenCard, confirmSafetyCard, setSpendingLimit, currentSession, dismissContactCard, dismissSafetyCard, newSession, onAgentStage, onAgentTrace, onLateSavedSetting, pauseMittens, saveContactCard, type AgentContext, type ContactCardEvent, type SafetyCardEvent, type LimitCardEvent, type AlertCardEvent, type TokenCardEvent } from "./api";
import type { DevTraceEntry } from "@/workers/devStages";
import type { AlertCardEntry, ChatMessage, ContactCardEntry, CreatedGiftDraft, LimitCardEntry, MittensMessage, SafetyCardEntry, TokenCardEntry } from "./types";
import { DEV_TOOLS, INSTALLER_STEPS } from "@/lib/devSteps";

type DraftMessage = Extract<MittensMessage, { kind: "draft" }>;
type BatchDraftMessage = Extract<MittensMessage, { kind: "batch_draft" }>;
/** What signing can change on a draft's card: its status and note, or (a new swap quote) the whole card. */
export type DraftUpdate = Partial<Pick<DraftMessage, "status" | "note" | "explorerUrl" | "review" | "signable">>;

/** The Attach button's chip. */
export type AttachmentState =
  | { kind: "none" }
  /** The file dialog is open: no chip yet. */
  | { kind: "picking" }
  | { kind: "checking" }
  | { kind: "ready"; handle: string; label: string; card: PickedCard }
  | { kind: "rejected"; line: string };

/** A pasted file is not a way in (spec document-attachments §2.2.7). */
export const PASTE_LINE = "Use the Attach button to add an invoice.";

interface ChatState {
  /** The worker's session for this conversation; null until the first message. */
  sessionId: string | null;
  messages: ChatMessage[];
  /** True while Mittens is working on a reply. Sending is paused until it arrives. */
  thinking: boolean;
  /** DEV ONLY: the pipeline step while thinking (shown under the dots). TODO(frontend): remove. */
  stage: string | null;
  /** DEV ONLY: completed trace steps streamed live while thinking. TODO(frontend): remove. */
  liveTrace: DevTraceEntry[];
  /** Current text in the chat composer, shared so clarify options populate it for editing. */
  composerDraft: string;
  /** Incremented whenever a clarify option or suggestion chip asks to focus the composer. */
  composerFocusSeq: number;
  setComposerDraft: (text: string) => void;
  pickOption: (text: string) => void;
  /** `ctx`: the selected real wallet and account; null for the demo accounts. A picked invoice goes with it. */
  send: (text: string, ctx: AgentContext | null, opts?: { confirmedNotPhrase?: boolean }) => Promise<void>;
  /** The invoice picked with the Attach button, waiting to go with the next message (spec document-attachments §9). */
  attachment: AttachmentState;
  /** Attach: Rust opens the PDF dialog and checks the file (up to ~30 s). */
  attachInvoice: () => Promise<void>;
  /** A PDF was dragged onto the window: Rust checks it for this chat, exactly as a picked one. */
  attachDropped: () => Promise<void>;
  /** The chip's remove button: the picked invoice is dropped in Rust too. */
  removeAttachment: () => Promise<void>;
  /** A pasted file: not a way in (spec §2.2.7); the chip says to use the Attach button. */
  refusePaste: () => void;
  /** Dismiss on a document card: the harness and Rust drop the invoice. */
  dismissDocumentCard: (replyId: string) => Promise<void>;
  /** Pauses/stops the active agent turn without emitting a reply; keeps partial dev trace in dev mode. */
  pause: () => Promise<void>;
  /** Sends again the message that a failed reply answered. */
  retry: (replyId: string, ctx: AgentContext | null) => Promise<void>;
  /** "It isn't a recovery phrase, send it": sends the held message again, skipping only that check. */
  sendAnyway: (replyId: string, ctx: AgentContext | null) => Promise<void>;
  updateDraft: (replyId: string, update: DraftUpdate) => void;
  /**
   * What signing a draft led to, shown on its card. A transaction still pending is then followed
   * until the network settles it (spinner → tick or cross), even if the card leaves the screen.
   */
  applySignResult: (replyId: string, result: SignResult) => void;
  /** Updates one transaction card inside a multi-step batch draft reply and follows it until settlement. */
  applyBatchSignResult: (replyId: string, itemIndex: number, result: SignResult) => void;
  /** A schedule reply's payment was scheduled (PIN approved): the card shows it's done. */
  markScheduled: (replyId: string, nextRunAt: number | null) => void;
  /** Updates a schedule_action card's selected candidate or confirmed/dismissed state across page switches. */
  markScheduleAction: (replyId: string, patch: { selectedId?: string; outcome?: "confirmed" | "dismissed" }) => void;
  /** A schedule card inside a batch_draft was scheduled (PIN approved). */
  markBatchScheduled: (replyId: string, scheduleIndex: number, nextRunAt: number | null) => void;
  /** A payment_link card's v2 link + one-time code was created (PIN approved). */
  markPaymentLinkCreated: (replyId: string, created: CreatedPaymentRequest) => void;
  /** A gift_form card was funded and shared (PIN approved). */
  markGiftCreated: (replyId: string, created: CreatedGiftDraft) => void;
  /** A contact from chat waiting for approval (goal contact-approval): a card in the conversation. */
  addContactCard: (card: ContactCardEvent) => void;
  /** Save on a contact card, with the name as shown (edited or not). Only a pending card can be saved. */
  saveContact: (entryId: string, name: string) => Promise<void>;
  /** Don't save on a contact card. */
  dismissContact: (entryId: string) => Promise<void>;
  /** A safety warning made less strict from chat, waiting for Confirm: a card in the conversation. */
  addSafetyCard: (card: SafetyCardEvent) => void;
  /** Confirm on a safety card, with the picked option's index. Only a pending card can be confirmed. */
  confirmSafety: (entryId: string, choice: number) => Promise<void>;
  /** Cancel on a safety card. */
  dismissSafety: (entryId: string) => Promise<void>;
  /** A spending-limit change from chat, waiting for the PIN: a card in the conversation. */
  addLimitCard: (card: LimitCardEvent) => void;
  /** A price alert to create / delete / move, waiting for Confirm (goal 261130-price-alerts). */
  addAlertCard: (card: AlertCardEvent) => void;
  confirmAlert: (entryId: string) => Promise<void>;
  dismissAlert: (entryId: string) => Promise<void>;
  /** A followed/unlisted token list update waiting for Confirm. */
  addTokenCard: (card: TokenCardEvent) => void;
  confirmToken: (entryId: string) => Promise<void>;
  dismissToken: (entryId: string) => Promise<void>;
  /** Saves a pending limit card with the PIN, plus the device password for a raise (through Rust). Throws Rust's message, so the PIN dialog shows it and stays open. Neither is kept. */
  saveLimit: (entryId: string, pin: string, password?: string) => Promise<void>;
  /** Cancel on a limit card. */
  dismissLimit: (entryId: string) => void;
  /** "New chat": a new session in the worker and an empty conversation. */
  reset: () => Promise<void>;
}

const newId = () => crypto.randomUUID();

/** The user's message that a reply answered (the last one before it). */
function questionBefore(messages: ChatMessage[], replyId: string): string | null {
  const before = messages.slice(0, messages.findIndex((m) => m.id === replyId));
  return before.reverse().find((m) => m.role === "user")?.text ?? null;
}

/** Cards whose transaction is being followed (followTx), so a second result doesn't start another. */
const following = new Set<string>();

/** Late saved settings are listened for once, from the first message on. */
let listening = false;

let turnSeq = 0;
const cancelledTurns = new Set<number>();

export const useChatStore = create<ChatState>()((set, get) => ({
  sessionId: null,
  messages: [],
  thinking: false,
  stage: null,
  liveTrace: [],
  composerDraft: "",
  composerFocusSeq: 0,

  setComposerDraft: (text) => set({ composerDraft: text }),
  pickOption: (text) => set((s) => ({ composerDraft: text, composerFocusSeq: s.composerFocusSeq + 1 })),

  send: async (text, ctx, opts) => {
    if (get().thinking) return;
    const myTurn = ++turnSeq;
    if (!listening) {
      listening = true;
      onLateSavedSetting(
        (note) => set((s) => ({ messages: [...s.messages, { id: newId(), role: "note", text: note }] })),
        (card) => get().addContactCard(card),
        (card) => get().addSafetyCard(card),
        (card) => get().addLimitCard(card),
        (card) => get().addAlertCard(card),
        (card) => get().addTokenCard(card),
      );
      onAgentStage((stage) => set((s) => (s.thinking ? { stage } : {})));
      onAgentTrace((liveTrace) => set((s) => (s.thinking ? { liveTrace } : {})));
    }
    set((s) => ({ messages: [...s.messages, { id: newId(), role: "user", text, sentAt: Date.now() }], thinking: true, liveTrace: [] }));
    let sessionId = get().sessionId;
    try {
      sessionId ??= await currentSession();
    } catch {
      sessionId = null; // the worker is down: askMittens reports it
    }
    if (cancelledTurns.has(myTurn)) {
      cancelledTurns.delete(myTurn);
      return;
    }
    useLlmFallbackStore.getState().setSessionId(sessionId);
    useWebSearchStore.getState().setSessionId(sessionId);
    useLlmFallbackStore.getState().clearDeclined();
    useWebSearchStore.getState().clearDeclined();
    set({ sessionId });
    const att = get().attachment;
    if (att.kind === "ready" || att.kind === "rejected") set({ attachment: { kind: "none" } });
    const reply = await askMittens(sessionId ?? "", text, ctx, { ...opts, ...(att.kind === "ready" ? { attachment: { handle: att.handle } } : {}) });
    // "New chat" or paused while waiting: the reply is dropped.
    if (get().sessionId !== sessionId || cancelledTurns.has(myTurn) || !reply) {
      cancelledTurns.delete(myTurn);
      return;
    }
    const shown = reply.kind === "document" && att.kind === "ready" ? { ...reply, card: att.card } : reply;
    set((s) => ({ messages: [...s.messages, { id: newId(), role: "mittens", ...shown }], thinking: false, stage: null, liveTrace: [] }));
  },

  pause: async () => {
    if (!get().thinking) return;
    cancelledTurns.add(turnSeq);
    const activeSession = get().sessionId;
    set({ thinking: false, stage: null, liveTrace: [] });
    const devTrace = await pauseMittens();
    if ((DEV_TOOLS || INSTALLER_STEPS) && devTrace.length > 0 && get().sessionId === activeSession) {
      set((s) => ({ messages: [...s.messages, { id: newId(), role: "paused_trace", devTrace }] }));
    }
  },

  retry: async (replyId, ctx) => {
    const question = questionBefore(get().messages, replyId);
    if (question) await get().send(question, ctx);
  },

  sendAnyway: async (replyId, ctx) => {
    const question = questionBefore(get().messages, replyId);
    if (question) await get().send(question, ctx, { confirmedNotPhrase: true });
  },

  updateDraft: (replyId, update) =>
    set((s) => ({ messages: s.messages.map((m) => (m.id === replyId && m.role === "mittens" && m.kind === "draft" ? { ...m, ...update } : m)) })),

  applySignResult: (replyId, r) => {
    const { messages, updateDraft, sessionId } = get();
    const draft = messages.find((m): m is DraftMessage => m.id === replyId && m.role === "mittens" && m.kind === "draft");
    if (!draft) return;
    // A settled card stays settled: a later "still pending" check (a swap is confirmed at its receipt,
    // its follower counts 3 confirmations) never turns a tick back into a spinner.
    if ((draft.status === "confirmed" || draft.status === "failed") && r.status !== "ready") return;
    const wallet = draft.signable?.wallet ?? null;
    if (r.status === "ready") {
      // A re-prepared swap: a new card, signed with the same wallet.
      updateDraft(replyId, { status: "ready", note: r.note, explorerUrl: undefined, review: r.review, signable: wallet ? { draft: r.draft, wallet } : null });
      return;
    }
    const explorerUrl =
      r.outcome?.explorerUrl || (r.outcome?.hash ? explorerTxUrl(r.outcome.chainId || "eip155:11155111", r.outcome.hash) : undefined) || undefined;
    // A payment from an attached invoice (spec §9.5): pending once broadcast, then confirmed / failed when settled.
    const doc = draft.signable?.document;
    if (doc && r.status === "pending" && r.outcome) void markDocumentBroadcast(doc.sessionId, doc.docId, r.outcome.hash);
    if (doc && draft.status === "pending" && (r.status === "confirmed" || r.status === "failed")) {
      void markDocumentOutcome(doc.sessionId, doc.docId, r.status);
    }
    if (doc && draft.status === "pending" && r.status === "unclear" && r.replaced) {
      void markDocumentOutcome(doc.sessionId, doc.docId, r.replaced === "other" ? "dropped" : "unknown");
    }
    updateDraft(replyId, { status: r.status, ...(r.note ? { note: r.note } : {}), ...(explorerUrl ? { explorerUrl } : {}) });
    if (!r.outcome || !draft.signable || following.has(replyId)) return;
    following.add(replyId);
    const stillHere = () => get().sessionId === sessionId && get().messages.some((m) => m.id === replyId);
    void followTx(r.outcome, draft.signable.draft.preview.from, (u) => get().applySignResult(replyId, u), stillHere).finally(() => following.delete(replyId));
  },

  applyBatchSignResult: (replyId, itemIndex, r) => {
    const { messages, sessionId } = get();
    const batch = messages.find((m): m is BatchDraftMessage => m.id === replyId && m.role === "mittens" && m.kind === "batch_draft");
    const item = batch?.items.find((x) => x.index === itemIndex);
    if (!batch || !item) return;
    if ((item.status === "confirmed" || item.status === "failed") && r.status !== "ready") return;
    const wallet = item.signable?.wallet ?? null;
    const patchItem = (patch: Partial<BatchDraftMessage["items"][number]>) =>
      set((s) => ({
        messages: s.messages.map((m) =>
          m.id === replyId && m.role === "mittens" && m.kind === "batch_draft"
            ? { ...m, items: m.items.map((x) => (x.index === itemIndex ? { ...x, ...patch } : x)) }
            : m,
        ),
      }));
    if (r.status === "ready") {
      patchItem({ status: "ready", note: r.note, explorerUrl: undefined, review: r.review, signable: wallet ? { draft: r.draft, wallet } : null });
      return;
    }
    const explorerUrl =
      r.outcome?.explorerUrl || (r.outcome?.hash ? explorerTxUrl(r.outcome.chainId || "eip155:11155111", r.outcome.hash) : undefined) || undefined;
    patchItem({ status: r.status, ...(r.note ? { note: r.note } : {}), ...(explorerUrl ? { explorerUrl } : {}) });
    const followKey = `${replyId}#${itemIndex}`;
    if (!r.outcome || !item.signable || following.has(followKey)) return;
    following.add(followKey);
    const stillHere = () => get().sessionId === sessionId && get().messages.some((m) => m.id === replyId);
    void followTx(r.outcome, item.signable.draft.preview.from, (u) => get().applyBatchSignResult(replyId, itemIndex, u), stillHere).finally(() =>
      following.delete(followKey),
    );
  },

  markScheduled: (replyId, nextRunAt) => {
    const form = get().messages.find((m) => m.id === replyId && m.role === "mittens" && m.kind === "schedule_form");
    set((s) => ({ messages: s.messages.map((m) => (m.id === replyId && m.role === "mittens" && m.kind === "schedule_form" ? { ...m, scheduled: { nextRunAt } } : m)) }));
    // A schedule made from an invoice settles that invoice (spec §5: dismissed, outcome scheduled).
    if (form?.role === "mittens" && form.kind === "schedule_form" && form.document) void dismissDocument(form.document.sessionId, form.document.docId);
  },

  markScheduleAction: (replyId, patch) =>
    set((s) => ({
      messages: s.messages.map((m) =>
        m.id === replyId && m.role === "mittens" && m.kind === "schedule_action" ? { ...m, ...patch } : m,
      ),
    })),

  markPaymentLinkCreated: (replyId, created) =>
    set((s) => ({
      messages: s.messages.map((m) => (m.id === replyId && m.role === "mittens" && m.kind === "payment_link" ? { ...m, created } : m)),
    })),

  markGiftCreated: (replyId, created) =>
    set((s) => ({
      messages: s.messages.map((m) => (m.id === replyId && m.role === "mittens" && m.kind === "gift_form" ? { ...m, created } : m)),
    })),

  markBatchScheduled: (replyId, scheduleIndex, nextRunAt) =>
    set((s) => ({
      messages: s.messages.map((m) =>
        m.id === replyId && m.role === "mittens" && m.kind === "batch_draft" && m.schedules
          ? {
              ...m,
              schedules: m.schedules.map((sch) => (sch.index === scheduleIndex ? { ...sch, scheduled: { nextRunAt } } : sch)),
            }
          : m,
      ),
    })),

  attachment: { kind: "none" },

  attachInvoice: () => attach(pickDocument),
  attachDropped: () => attach(takeDroppedDocument),

  removeAttachment: async () => {
    const att = get().attachment;
    set({ attachment: { kind: "none" } });
    if (att.kind === "ready") await dismissPicked(att.handle).catch(() => {});
  },

  refusePaste: () => set({ attachment: { kind: "rejected", line: PASTE_LINE } }),

  dismissDocumentCard: async (replyId) => {
    const { messages, sessionId } = get();
    const m = messages.find((x) => x.id === replyId && x.role === "mittens" && x.kind === "document");
    if (!m || m.role !== "mittens" || m.kind !== "document" || m.dismissed || !sessionId) return;
    set((s) => ({ messages: s.messages.map((x) => (x.id === replyId && x.role === "mittens" && x.kind === "document" ? { ...x, dismissed: true } : x)) }));
    await dismissDocument(sessionId, m.docId);
  },

  addContactCard: (card) =>
    set((s) => ({ messages: [...s.messages, { id: newId(), role: "contact", ...card, status: "pending", line: null }] })),

  saveContact: async (entryId, name) => {
    const card = contactEntry(get().messages, entryId);
    if (!card || card.status !== "pending" || !name.trim()) return;
    updateCard(set, entryId, { status: "saving" });
    const r = await saveContactCard(card.cardId, name.trim());
    updateCard(set, entryId, { status: r.ok ? "saved" : "refused", line: r.line });
  },

  dismissContact: async (entryId) => {
    const card = contactEntry(get().messages, entryId);
    if (!card || card.status !== "pending") return;
    updateCard(set, entryId, { status: "dismissed" });
    await dismissContactCard(card.cardId);
  },

  addSafetyCard: (card) =>
    set((s) => ({ messages: [...s.messages, { id: newId(), role: "safety", ...card, status: "pending", line: null }] })),

  confirmSafety: async (entryId, choice) => {
    const card = safetyEntry(get().messages, entryId);
    const change = card?.changes[choice];
    if (!card || card.status !== "pending" || change === undefined) return;
    updateCard(set, entryId, { status: "saving" });
    const r = await confirmSafetyCard(card.cardId, change);
    updateCard(set, entryId, { status: r.ok ? "saved" : "refused", line: r.line });
  },

  dismissSafety: async (entryId) => {
    const card = safetyEntry(get().messages, entryId);
    if (!card || card.status !== "pending") return;
    updateCard(set, entryId, { status: "dismissed" });
    await dismissSafetyCard(card.cardId);
  },

  addLimitCard: (card) =>
    set((s) => ({ messages: [...s.messages, { id: newId(), role: "limit", ...card, status: "pending", line: null }] })),

  saveLimit: async (entryId, pin, password) => {
    const card = get().messages.find((m): m is LimitCardEntry => m.id === entryId && m.role === "limit");
    if (!card || card.status !== "pending") throw new Error("This card was already used.");
    await setSpendingLimit(card.wallet, card.toWei, pin, password);
    updateLimit(set, entryId, { status: "saved", line: `Saved: your spending limit for ${card.wallet} is now ${card.toEth} ETH per transaction.` });
  },

  dismissLimit: (entryId) => updateLimit(set, entryId, { status: "dismissed" }),

  addAlertCard: (card) =>
    set((s) => ({ messages: [...s.messages, { id: newId(), role: "alert", ...card, status: "pending", line: null }] })),

  confirmAlert: async (entryId) => {
    const card = alertEntry(get().messages, entryId);
    if (!card || card.status !== "pending") return;
    updateCard(set, entryId, { status: "saving" });
    const r = await confirmAlertCard(card.cardId);
    updateCard(set, entryId, { status: r.ok ? "saved" : "refused", line: r.line });
  },

  dismissAlert: async (entryId) => {
    const card = alertEntry(get().messages, entryId);
    if (!card || card.status !== "pending") return;
    updateCard(set, entryId, { status: "dismissed" });
    await dismissAlertCard(card.cardId);
  },

  addTokenCard: (card) =>
    set((s) => ({ messages: [...s.messages, { id: newId(), role: "token", ...card, status: "pending", line: null }] })),

  confirmToken: async (entryId) => {
    const card = tokenEntry(get().messages, entryId);
    if (!card || card.status !== "pending") return;
    updateCard(set, entryId, { status: "saving" });
    const r = await confirmTokenCard(card.cardId);
    updateCard(set, entryId, { status: r.ok ? "saved" : "refused", line: r.line });
  },

  dismissToken: async (entryId) => {
    const card = tokenEntry(get().messages, entryId);
    if (!card || card.status !== "pending") return;
    updateCard(set, entryId, { status: "dismissed" });
    await dismissTokenCard(card.cardId);
  },

  reset: async () => {
    if (get().thinking) {
      cancelledTurns.add(turnSeq);
      void pauseMittens();
    }
    let sessionId: string | null = null;
    try {
      sessionId = await newSession();
    } catch {
      // the worker is down: the next message asks it for a session again
    }
    useLlmFallbackStore.getState().setSessionId(sessionId);
    useWebSearchStore.getState().setSessionId(sessionId);
    set({ sessionId, messages: [], thinking: false, stage: null });
  },
}));

function contactEntry(messages: ChatMessage[], entryId: string): ContactCardEntry | undefined {
  return messages.find((m): m is ContactCardEntry => m.id === entryId && m.role === "contact");
}

function updateLimit(set: (f: (s: ChatState) => Partial<ChatState>) => void, entryId: string, update: Partial<Pick<LimitCardEntry, "status" | "line">>) {
  set((s) => ({ messages: s.messages.map((m) => (m.id === entryId && m.role === "limit" && m.status === "pending" ? { ...m, ...update } : m)) }));
}

function safetyEntry(messages: ChatMessage[], entryId: string): SafetyCardEntry | undefined {
  return messages.find((m): m is SafetyCardEntry => m.id === entryId && m.role === "safety");
}

function alertEntry(messages: ChatMessage[], entryId: string): AlertCardEntry | undefined {
  return messages.find((m): m is AlertCardEntry => m.id === entryId && m.role === "alert");
}

function tokenEntry(messages: ChatMessage[], entryId: string): TokenCardEntry | undefined {
  return messages.find((m): m is TokenCardEntry => m.id === entryId && m.role === "token");
}

function updateCard(set: (f: (s: ChatState) => Partial<ChatState>) => void, entryId: string, update: Partial<Pick<ContactCardEntry, "status" | "line">>) {
  set((s) => ({ messages: s.messages.map((m) => (m.id === entryId && (m.role === "contact" || m.role === "safety" || m.role === "alert" || m.role === "token") ? { ...m, ...update } : m)) }));
}

/** The Attach button and a drop share one path: Rust checks the file, the chip shows "checking" only once there is one. */
async function attach(take: typeof pickDocument): Promise<void> {
  const { getState: get, setState: set } = useChatStore;
  if (get().attachment.kind === "picking" || get().attachment.kind === "checking") return;
  let sessionId = get().sessionId;
  try {
    sessionId ??= await currentSession();
  } catch {
    sessionId = null;
  }
  if (!sessionId) return set({ attachment: { kind: "rejected", line: documentLine("doc.unavailable") } });
  useLlmFallbackStore.getState().setSessionId(sessionId);
  useWebSearchStore.getState().setSessionId(sessionId);
  set({ sessionId, attachment: { kind: "picking" } });
  const r = await take(sessionId, () => set({ attachment: { kind: "checking" } })).catch(() => ({ status: "rejected" as const, code: "doc.helper_failed" }));
  if (r.status === "picked") {
    const who = r.card.payeeName ?? `${r.card.payeeAddress.slice(0, 6)}…${r.card.payeeAddress.slice(-4)}`;
    set({ attachment: { kind: "ready", handle: r.handle, label: `${who} · ${r.card.amount} ${r.card.unit}`, card: r.card } });
  } else if (r.status === "rejected") set({ attachment: { kind: "rejected", line: documentLine(r.code) } });
  else set({ attachment: { kind: "none" } });
}
