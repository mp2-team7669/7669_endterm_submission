/**
 * The pipeline agent as the desktop app hosts it (docs/tasks/app-wiring-and-memory.md, Phase 1).
 * The agent worker (frontend/src/workers/agent.worker.ts) is a thin Comlink shell around this, so the
 * wiring is tested in Node with the mock platform (tests/pipeline/appAgent.test.ts).
 *
 * What it adds around createPipelineAgent (which it calls, unchanged):
 *   - A background preference job per message (prefs/background.ts; docs/tasks/pipeline-improvements.md
 *     Part A), started when the message arrives and run in parallel with the turn: its own checks,
 *     then safety settings (appSafety.ts, stricter only), contacts from chat (appContacts.ts) and the
 *     preference extractor (PreferenceProvider over Platform.preferences, whose extractor runs in its
 *     own worker). The turn runs on the message with those clauses removed (prefs/clauses.ts) and
 *     waits for the job's saves only where it reads them (the optional `awaitGlobalWrites` hook, and
 *     before session memory loads when the message saves a contact). The job's lines go under the
 *     reply when ready, or arrive later as a `notice` / late `saved` event. A message that is only
 *     preference clauses gets their lines as the reply (no model; a pending request is left alone).
 *   - One Prompt Guard call per message, on the message as typed: the turn and the job share it.
 *   - DbContacts: the encrypted address book (Platform.contacts). Locked → empty, and the turn's
 *     skippedChecks says "Address book is locked".
 *   - Preference events (no cards yet): a display-currency save becomes a fixed line under the reply.
 *     Questions ("Make account 0x12…34 your default?") are NOT shown: PLACEHOLDER(pref-cards). They
 *     stay in the provider and are dropped by newChat(). A draft whose recipient was added from chat
 *     and not confirmed carries `recipientOrigin` for the review card.
 *   - Session memory (Phase 3, appMemory.ts): references like "send her 5$" resolve from what the
 *     user said earlier in this chat (rule A), through the pipeline's optional `classify` and
 *     `sessionSummary` hooks. The reply and the card mark such values "(from your earlier message)",
 *     and a disagreement with the address book is shown (`collision`).
 *   - Safety warnings through the optional `safetyWarnings` hook; `fullAddress` tells the review card
 *     to show addresses in full.
 *   - One turn at a time; one job at a time, in message order.
 *
 * Nothing here signs, broadcasts or reaches a model: signing stays in the UI (features/actions).
 */
import { z } from "zod";
import { DbContacts } from "../../contacts/db";
import { contactLines, recipientOrigin, type RecipientOrigin } from "../../contacts/fromChat";
import { PendingCards, PendingContacts, type PendingContact } from "../../contacts/pending";
import type { Platform } from "../../platform/types";
import { HarnessResponse, type HarnessContext, type LlmStatus, type LlmTransport } from "../../schemas/harness";
import type { GuardResult } from "../../security/promptGuard";
import { DEFAULT_CONFIG, pipelineOptions, switchModes } from "../../security/switches";
import { classifyIntent, scrubSecrets, type AssetSource } from "../intent";
import { englishWords, likelyPhraseLevel, phraseExposure, type PhraseLevel } from "../intent/likelyPhrase";
import { glueDictionary, splitGlued } from "../intent/glued";
import { PreferenceJobs, type JobWrites, type PreferenceJob } from "../prefs/background";
import { hasClauses } from "../prefs/clauses";
import { svmContactClause } from "../prefs/contactDetect";
import type { PrefSuggestion } from "../prefs/analyze";
import type { Extractor } from "../prefs/extractor";
import { PreferenceProvider, type PrefEvent } from "../prefs/provider";
import { createPipelineAgent, createPipelineAgentV2 } from "./agent";
import type { TurnTraceCategory, TurnTraceStatus, TurnTraceStep } from "./turnV2";
import type { PaymentOutcome } from "../documents/store";
export type { TurnTraceCategory, TurnTraceStatus, TurnTraceStep };
import { checkWholeMessage, GATE_MAX_CHARS } from "./appGate";
import { ALERT_RULE, alertReply, confirmAlertCard, alertLines, type AlertCardAction } from "./appAlerts";
import { answerPnl, isPnlQuestion, PNL_RULE } from "./appPnl";
import { readReminder, REMINDER_RULE, saveReminder } from "./appReminders";
import { wantsPaymentLink } from "./paymentLinks";
import { readAlert } from "../prefs/alerts";
import { AppMemory, type Collision, type MemoryValue } from "./appMemory";
import { saveContact } from "./appContacts";
import { applySafetyStatements, confirmSafetyChange, createSafetyWarnings, displaySettings, safetyLines, settingsText, type SafetyChange } from "./appSafety";
import { ASKS_QUESTION, asksForSettings, LOOSEN_CUE, MAY_LOOSEN, modelLoosening, parseSafetyStatements } from "../prefs/safety";
import { limitLines, limitRequest, walletLimitEth, withWalletLimit, type LimitChange } from "./appLimit";
import { asksForLimit, parseLimitRequest } from "../prefs/spendingLimit";
import { isMetaRequest } from "./metaRequests";
import { defaultAccountContext } from "./preferences";
import { responses } from "./responses";
import { SessionStore } from "./session";

/** How long the turn waits for its message's own safety-setting and contact saves (Part A, point 6). */
export const WRITES_WAIT_MS = 2_000;
/** A message that is only preference clauses waits this long for its job: the lines are the reply. */
export const ONLY_CLAUSES_WAIT_MS = 5_000;
export const WRITES_NOT_READY = "Preference changes from this message weren't ready";
export const STILL_SAVING = "Saving that now. I'll confirm here in a moment.";
/** The preference extractor (its own worker in the app) answers within this, or the message's preferences are skipped and said. */
export const EXTRACTOR_TIMEOUT_MS = 10_000;

/** The fixed line under a reply when the display currency was saved from the message. */
export const savedCurrencyLine = (value: string): string => `Saved: amounts in ${value}. Change it in Settings.`;

export interface AppMessage {
  sessionId: string;
  text: string;
  ctx?: HarnessContext;
  /**
   * The user pressed "send it anyway" on a held message (LIKELY_PHRASE_RULE): the likely-phrase check
   * is skipped for this message. Every other check still runs, the strict secret check included.
   */
  confirmedNotPhrase?: boolean;
  /** Active on-device local model id when local mode is selected in the UI. */
  localModel?: string;
  /**
   * An invoice the user attached: only Rust's opaque handle (spec document-attachments §2.2.4). Anything else in
   * this field (JSON, bytes, a path) is refused; the extraction itself is taken from Rust by the handle.
   */
  attachment?: unknown;
}

/** The only shape `AppMessage.attachment` may have. */
const Attachment = z.strictObject({ handle: z.string().regex(/^[0-9a-f]{64}$/) });

/** Fixed lines for attachments that can't be used. */
export const attachmentLines = {
  invalid: "That attachment isn't valid. Use the Attach button to add an invoice.",
  unavailable: "Attaching invoices isn't available here.",
  expired: "That attachment expired or was already used. Attach the invoice again.",
} as const;

/** The rule of a message held because it may hold a recovery phrase (goal seed-typo-guard). */
export const LIKELY_PHRASE_RULE = "security.likely_mnemonic";
/** The rule of a message blocked because it holds a recovery phrase with many typos (no way around). */
export const MISTYPED_PHRASE_RULE = "security.mistyped_mnemonic";
/** The rule of a message blocked because it holds part of a recovery phrase, 8+ words (goal partial-seed-guard; no way around). */
export const PARTIAL_PHRASE_RULE = "security.partial_mnemonic";
/** "What are my settings?" answered from the saved values, with no LLM. */
export const SETTINGS_READ_RULE = "settings.read";
/** Audit rule of the reply to "set my spending limit to …" (a PIN card, or a fixed line). */
export const LIMIT_RULE = "limit.from_chat";

export interface AppTurn {
  response: HarnessResponse;
  /** Fixed lines shown under the reply (e.g. the saved display currency). Never model text. */
  notes: string[];
  /**
   * A draft's recipient that was added from chat and isn't confirmed yet: the review card says so and
   * shows the full address (PLACEHOLDER(contact-confirm)). Null otherwise.
   */
  recipientOrigin?: RecipientOrigin | null;
  /** Values taken from earlier in this chat: the card marks them "(from your earlier message)". */
  fromMemory?: MemoryValue[];
  /** Session memory and the address book disagree about this person's address: both are shown. */
  collision?: Collision | null;
  /** The user's always_full_address safety setting: the review card shows every address in full. */
  fullAddress?: boolean;
}

export type { Collision, MemoryValue, RecipientOrigin };

/**
 * A preference event, whether its line was already put under a reply (`inReply`), and the fixed line
 * to show for it (`note`; null when there is none). A late save (inReply false) shows its note on its own.
 * `notice`: the safety-setting and contact lines of a message whose job finished after its reply.
 */
export type AppPrefEvent =
  | (PrefEvent & { inReply: boolean; note: string | null })
  | { type: "notice"; lines: string[]; inReply: false; note: string }
  /** A contact from chat waits for its approval card (goal contact-approval). Saved only by confirmContact. */
  | { type: "contact_pending"; item: PendingContact; inReply: false; note: null }
  /** A safety warning made less strict from chat waits for its confirm card (v2). Saved only by confirmSafety. */
  | { type: "safety_pending"; item: PendingSafetyCard; inReply: false; note: null }
  /** A spending-limit change waiting for the PIN on its card (v2). The UI saves it through Rust; the agent never does. */
  | { type: "limit_pending"; item: LimitChange & { id: string }; inReply: false; note: null }
  /** A price alert to create, delete or move, waiting for its confirm card (goal 261130-price-alerts). Saved only by confirmAlert. */
  | { type: "alert_pending"; item: { id: string; label: string }; inReply: false; note: null };

export type { PendingContact };

/** One option: confirm or cancel. Several ("stop warning me"): the user picks one. */
export interface PendingSafetyCard {
  id: string;
  createdAt: number;
  options: SafetyChange[];
}

// Types the UI needs to render a turn (type-only: the main thread never bundles the pipeline).
export type { HarnessContext, HarnessResponse, Issue, ReviewCard } from "../../schemas/harness";
export type { AgentDraft } from "../orchestrator/draft";

export interface AppAgent {
  handleMessage(message: AppMessage, opts?: { signal?: AbortSignal }): Promise<AppTurn>;
  /** The current chat's session id. */
  sessionId(): string;
  /** Ends the chat: drops its pending request and the provider's questions and undo. Returns the new session id. */
  newChat(): string;
  /** PLACEHOLDER(pref-cards): forwarded so the UI can show cards later. */
  onPreferenceEvent(listener: (e: AppPrefEvent) => void): () => void;
  confirmPreference(id: string): Promise<boolean>;
  dismissPreference(id: string): boolean;
  undoPreference(): Promise<boolean>;
  /**
   * The user pressed Save on a contact card (`contact_pending`), optionally with an edited name. Every
   * rule runs again on these exact values before anything is saved. `line` is the fixed text to show.
   * A card saves at most once; an unknown, used or expired card saves nothing.
   */
  confirmContact(id: string, name?: string): Promise<{ ok: boolean; line: string }>;
  /** The user pressed Don't save. False if there was no such card. */
  dismissContact(id: string): boolean;
  /**
   * The user pressed Confirm on a safety card (`safety_pending`), with the option they picked (index,
   * default 0). Saves only if the setting still has the value the card showed. A card saves at most
   * once; an unknown, used or expired card, or an option it doesn't have, saves nothing.
   */
  confirmSafety(id: string, choice?: number): Promise<{ ok: boolean; line: string }>;
  /** The user pressed Cancel. False if there was no such card. */
  dismissSafety(id: string): boolean;
  /** Confirm on a price-alert card (`alert_pending`): the values are checked again, then Rust saves. At most once. */
  confirmAlert?(id: string): Promise<{ ok: boolean; line: string }>;
  /** Cancel on a price-alert card. */
  dismissAlert?(id: string): boolean;
  /** Bootstraps Tor and checks attestation in the sidecar. Sends no prompt. */
  warm(): Promise<LlmStatus | null>;
  /** A payment drafted from an invoice was broadcast (spec document-attachments §5): the invoice becomes pending. */
  markDocumentBroadcast?(sessionId: string, docId: string, txHash: string): Promise<void>;
  /** watchTx's outcome for that payment: confirmed → paid; dropped / failed → back to active with a warning. */
  markDocumentOutcome?(sessionId: string, docId: string, outcome: PaymentOutcome): Promise<void>;
  /** The user dismissed the invoice: the harness and Rust both drop it. */
  dismissDocument?(sessionId: string, docId: string): Promise<void>;
  /** DEV ONLY: the classification the last turn actually used (v2), for the trace's intent row. */
  lastIntent?(): { result: unknown; ms: number } | null;
  /** DEV ONLY: full chronological trace of every step executed in the last v2 turn. */
  lastTrace?(): TurnTraceStep[];
}

export interface AppAgentOptions {
  platform: Platform;
  assets: AssetSource;
  extractor: Extractor;
  timezone?: string;
  /** For tests. */
  transport?: LlmTransport;
  sessions?: SessionStore;
  sleep?: (ms: number) => Promise<void>;
  newId?: () => string;
  /** How long a reply may wait for its message's preference job. Default 0: it never waits. */
  prefWaitMs?: number;
  /** How long the turn waits for this message's own safety-setting and contact saves. Default WRITES_WAIT_MS. */
  writesWaitMs?: number;
  /** Default EXTRACTOR_TIMEOUT_MS. */
  extractorTimeoutMs?: number;
  /** createAppAgentV2: where onnxruntime-web finds its WASM files in the worker ("/ort/"). */
  wasmPaths?: string;
  /** When true, skips intent classification and fast-path, using Tagger masking + Masked NEAR AI directly. */
  taggerOnly?: boolean;
  /** DEV ONLY: live stage listener invoked as internal pipeline steps progress. */
  onStage?: (stage: string) => void;
}

const newSessionId = (newId: () => string) => `chat-${newId()}`;

/** Resolves to the promise's value, or null if it isn't settled within `ms` (0: only if already settled). */
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<null>((done) => (timer = setTimeout(() => done(null), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** The reply to an attachment that can't be used: nothing ran and nothing was stored. */
function attachmentRefused(sessionId: string, messageId: string, rule: string, text: string): HarnessResponse {
  return HarnessResponse.parse({
    kind: "blocked",
    sessionId,
    messageId,
    text,
    warnings: [],
    audit: {
      step: "1_receive",
      rule,
      intent: null,
      stages: [],
      skippedChecks: [],
      llm: null,
      config: { switches: switchModes(DEFAULT_CONFIG), pipeline: pipelineOptions(DEFAULT_CONFIG) },
      timingsMs: { total: 0 },
    },
  });
}

/** The held or blocked reply to a likely recovery phrase: nothing ran and nothing was sent or kept. */
function phraseResponse(sessionId: string, messageId: string, level: PhraseLevel, ms: number, partial = false): HarnessResponse {
  const block = level === "block";
  return HarnessResponse.parse({
    kind: "blocked",
    sessionId,
    messageId,
    text: block ? responses.secret : responses.likelyPhrase,
    warnings: [],
    audit: {
      step: "1_receive",
      rule: block ? (partial ? PARTIAL_PHRASE_RULE : MISTYPED_PHRASE_RULE) : LIKELY_PHRASE_RULE,
      intent: null,
      stages: [],
      skippedChecks: [],
      llm: null,
      config: { switches: switchModes(DEFAULT_CONFIG), pipeline: pipelineOptions(DEFAULT_CONFIG) },
      timingsMs: { total: Math.max(0, ms) },
    },
  });
}

function fixedAnswer(sessionId: string, messageId: string, rule: string, text: string, gate: NonNullable<JobWrites["gate"]>, ms: number): HarnessResponse {
  return HarnessResponse.parse({
    sessionId,
    messageId,
    text,
    warnings: [],
    audit: {
      step: "route",
      rule,
      intent: null,
      stages: gate.stages,
      skippedChecks: [...new Set(gate.skipped)],
      llm: null,
      config: { switches: switchModes(gate.cfg), pipeline: pipelineOptions(gate.cfg) },
      timingsMs: { total: Math.max(0, ms) },
    },
    kind: "answer",
    source: "fixed",
    reminder: null,
  });
}

export function createAppAgent(o: AppAgentOptions): AppAgent {
  const newId = o.newId ?? (() => globalThis.crypto.randomUUID());
  const sessions = o.sessions ?? new SessionStore();
  const contacts = new DbContacts(o.platform.contacts);
  const wallets = () => o.platform.wallet.listWallets();
  const store: NonNullable<Platform["preferences"]> = o.platform.preferences ?? {
    get: async () => ({}),
    set: async () => {
      throw new Error("preferences are not available");
    },
    clear: async () => {
      throw new Error("preferences are not available");
    },
  };
  // A hung extractor (its worker stuck or gone) must not hang the provider's queue: past the timeout
  // the message gives no preferences, and the job's skipped line says so.
  const extractor: Extractor = {
    analyze: async (text) => {
      const found = await within(o.extractor.analyze(text), o.extractorTimeoutMs ?? EXTRACTOR_TIMEOUT_MS);
      if (found === null) throw new Error("the preference extractor didn't answer in time");
      return found;
    },
  };
  const prefs = new PreferenceProvider({ extractor, store, wallets });
  const memory = new AppMemory(o.platform);
  const classify = (t: string) => classifyIntent(t, { assets: o.assets });

  // ---- one Prompt Guard call per message, on the message as typed -------------------------------------
  const guards = new Map<string, Promise<GuardResult>>();
  const guardOnce = (messageId: string, text: string): Promise<GuardResult> => {
    let p = guards.get(messageId);
    if (!p) {
      p = o.platform.security.guard(text, "prompt_guard_input");
      guards.set(messageId, p);
    }
    return p;
  };
  /** The message the turn is running on: its input check is the check of the whole message as typed. */
  let running: { messageId: string; raw: string; text: string } | null = null;
  const guard: Platform["security"]["guard"] = (text, stage) =>
    stage === "prompt_guard_input" && running && (text === running.raw || text === running.text) ? guardOnce(running.messageId, running.raw) : o.platform.security.guard(text, stage);
  // A Proxy rather than a copy: in the worker the platform is a Comlink proxy, which can't be spread.
  const security = new Proxy(o.platform.security, { get: (t, k) => (k === "guard" ? guard : Reflect.get(t, k)) });
  const platform = new Proxy(o.platform, { get: (t, k) => (k === "security" ? security : Reflect.get(t, k)) });

  // The SVM's view of a clause as a contact statement (piece 4): the same time limit as the extractor.
  const contactSignal = o.extractor.contactSignal
    ? async (text: string) => {
        const r = await within(o.extractor.contactSignal!(text), o.extractorTimeoutMs ?? EXTRACTOR_TIMEOUT_MS);
        if (r === null) throw new Error("the preference model didn't answer in time");
        return r;
      }
    : undefined;
  const jobs = new PreferenceJobs({
    platform: o.platform,
    classify,
    provider: prefs,
    guard: guardOnce,
    ...(contactSignal ? { contactSignal } : {}),
    awaitingAnswer: (sessionId) => sessions.getPending(sessionId) !== null,
  });
  const pending = new PendingContacts(newId);
  /** The running turn's job, and its one wait for the job's writes (memory load and awaitGlobalWrites share it). */
  let job: PreferenceJob | null = null;
  let writesWait: Promise<JobWrites | null> | null = null;
  let writesLate = false;
  const awaitWrites = (): Promise<JobWrites | null> =>
    (writesWait ??= job
      ? within(job.writes, o.writesWaitMs ?? WRITES_WAIT_MS).then((w) => {
          if (!w) writesLate = true;
          return w;
        })
      : Promise.resolve(null));

  const agent = createPipelineAgent({
    classify: async (text) => memory.resolve(text, await classify(text)),
    sessionSummary: async () => memory.summary(),
    safetyWarnings: createSafetyWarnings(o.platform),
    awaitGlobalWrites: async () => {
      await awaitWrites();
    },
    platform,
    assets: o.assets,
    contacts,
    preferences: prefs,
    sessions,
    ...(o.timezone ? { timezone: o.timezone } : {}),
    ...(o.transport ? { transport: o.transport } : {}),
    ...(o.sleep ? { sleep: o.sleep } : {}),
  });

  const listeners = new Set<(e: AppPrefEvent) => void>();
  const emit = (e: AppPrefEvent) => {
    for (const l of listeners) {
      try {
        l(e);
      } catch {
        // a listener's failure is not the turn's
      }
    }
  };
  /** A job's events: a save in the reply, or (late) with its line to show on its own. */
  const emitEvents = (events: readonly PrefEvent[], inReply: boolean) => {
    for (const e of events) emit({ ...e, inReply: inReply && e.type === "saved", note: e.type === "saved" ? savedCurrencyLine(e.value) : null });
  };
  // Confirm / dismiss / undo (the provider's own events, outside any job).
  prefs.onChange((e) => emitEvents([e], false));

  let chat = newSessionId(newId);

  async function turn(message: AppMessage, j: PreferenceJob): Promise<AppTurn> {
    const t0 = Date.now();
    let cfg = null;
    try {
      cfg = await o.platform.security.config();
    } catch {
      cfg = null; // the turn reports it
    }
    await memory.begin(message.sessionId, cfg);
    job = j;
    writesWait = null;
    writesLate = false;
    const { clauses } = j;

    // A message that is only preference clauses: its lines are the reply (no turn, no model; a
    // pending request is left as it was). If the job's checks said no, the turn handles it whole.
    let text = clauses.remainder;
    if (hasClauses(clauses) && !text) {
      const r = await within(j.done, ONLY_CLAUSES_WAIT_MS);
      if (r?.applied && r.gate) {
        if (r.candidates.length) await memory.recordContacts(message.sessionId, r.candidates);
        emitEvents(r.events, true);
        const lines = [...r.safetyLines, ...r.contactLines];
        const rule = clauses.contacts.length ? "contacts.from_chat" : "safety.from_chat";
        const response = memory.stamp(fixedAnswer(message.sessionId, newId(), rule, lines.join("\n"), r.gate, Date.now() - t0));
        return { response, notes: [], recipientOrigin: null, fullAddress: (await displaySettings(o.platform)).alwaysFullAddress };
      }
      if (!r) return lateReply(message, j, t0);
      text = message.text;
    }

    // A message the rules didn't read as a contact but with one full address: the job's second detector
    // (intent veto + preference SVM, on that address's clause) decides first. A contact clause becomes
    // a card or a fixed line; the turn runs on the rest, or not at all when nothing else was asked.
    if (!clauses.contacts.length && svmContactClause(text) && sessions.getPending(message.sessionId) === null) {
      const w = await awaitWrites();
      if (w?.applied && w.gate && w.svmRemainder !== null) {
        if (w.candidates.length) await memory.recordContacts(message.sessionId, w.candidates);
        if (!w.svmRemainder) {
          const lines = [...w.safetyLines, ...w.contactLines];
          const response = memory.stamp(fixedAnswer(message.sessionId, newId(), "contacts.from_chat", lines.join("\n"), w.gate, Date.now() - t0));
          return { response, notes: [], recipientOrigin: null, fullAddress: (await displaySettings(o.platform)).alwaysFullAddress };
        }
        text = w.svmRemainder;
      }
    }

    // "always show me the full address and send …": this message's own setting applies to its reply.
    if (clauses.safety.length) await awaitWrites();
    const fullAddress = (await displaySettings(o.platform)).alwaysFullAddress;

    // "save Rahul as 0x… and send him …": a contact that passed every rule is remembered for this chat
    // before "him" resolves (it is saved to the address book only from its card).
    if (clauses.contacts.length) {
      const w = await awaitWrites();
      if (w?.candidates.length) await memory.recordContacts(message.sessionId, w.candidates);
    }
    await memory.load(message.sessionId);

    contacts.beginTurn();
    running = { messageId: j.messageId, raw: message.text, text };
    let response: HarnessResponse;
    let problem: string | null = null;
    try {
      response = await agent.handleMessage({
        sessionId: message.sessionId,
        messageId: j.messageId,
        text,
        ...(message.ctx ? { ctx: message.ctx } : {}),
        ...(message.localModel ? { localModel: message.localModel } : {}),
      });
    } finally {
      running = null;
      problem = contacts.endTurn();
    }
    const skipped = [problem, writesLate ? WRITES_NOT_READY : null].filter((x): x is string => x !== null && !response.audit.skippedChecks.includes(x));
    if (skipped.length) response = { ...response, audit: { ...response.audit, skippedChecks: [...response.audit.skippedChecks, ...skipped] } };

    // The job's lines go under the reply if they're ready; otherwise they arrive as a notice. (A
    // contact saved that late isn't in session memory: recording it now could race the next turn.)
    const writes = await within(j.writes, 0);
    const done = await within(j.done, o.prefWaitMs ?? 0);
    const jobSkipped = (done?.skipped ?? []).filter((x) => !response.audit.skippedChecks.includes(x));
    if (jobSkipped.length) response = { ...response, audit: { ...response.audit, skippedChecks: [...response.audit.skippedChecks, ...jobSkipped] } };
    const jobLines = writes ? [...writes.safetyLines, ...writes.contactLines] : [];
    if (done) emitEvents(done.events, true);
    void j.done.then((r) => {
      if (!writes) {
        const lines = [...r.safetyLines, ...r.contactLines];
        if (lines.length) emit({ type: "notice", lines, inReply: false, note: lines.join("\n") });
      }
      if (!done) emitEvents(r.events, false);
    });

    const mem = await memory.annotate(message.sessionId, response, { fullAddress });
    response = memory.stamp(mem.response);
    await memory.record(message.sessionId, text, response, isMetaRequest(text));
    const notes = [...jobLines, ...mem.notes, ...(done?.events ?? []).flatMap((e) => (e.type === "saved" ? [savedCurrencyLine(e.value)] : []))];
    const origin = response.kind === "draft" && response.review.recipient ? await recipientOrigin(response.review.recipient.address, o.platform.contacts, o.platform.contactOrigins) : null;
    return { response, notes, recipientOrigin: origin, fromMemory: mem.fromMemory, collision: mem.collision, fullAddress };
  }

  /** Only preference clauses, and the job is still running after ONLY_CLAUSES_WAIT_MS: say so; its lines follow as a notice. */
  async function lateReply(message: AppMessage, j: PreferenceJob, t0: number): Promise<AppTurn> {
    void j.done.then((r) => {
      const lines = [...r.safetyLines, ...r.contactLines];
      if (lines.length) emit({ type: "notice", lines, inReply: false, note: lines.join("\n") });
      emitEvents(r.events, false);
    });
    const cfg = await o.platform.security.config().catch(() => DEFAULT_CONFIG);
    const response = memory.stamp(fixedAnswer(message.sessionId, newId(), "prefs.still_saving", STILL_SAVING, { ok: true, cfg, stages: [], skipped: [] }, Date.now() - t0));
    return { response, notes: [], recipientOrigin: null, fullAddress: false };
  }

  let queue: Promise<unknown> = Promise.resolve();
  return {
    handleMessage(message) {
      // The preference job starts now, in parallel with the turn (which waits for the previous turn).
      const j = jobs.submit({ messageId: newId(), sessionId: message.sessionId, text: message.text, ...(message.ctx ? { ctx: message.ctx } : {}) });
      // Each contact that passed every rule becomes a card (once: `writes` resolves once), unless the chat
      // has changed meanwhile: a new chat drops cards, including ones still being checked.
      void j.writes.then((w) => {
        if (message.sessionId !== chat) return;
        for (const c of w.candidates) emit({ type: "contact_pending", item: pending.add(message.sessionId, c, message.ctx), inReply: false, note: null });
      });
      const run = queue.then(() => turn(message, j));
      queue = run.catch(() => {});
      // The memo lives until both the turn and the job are done.
      void Promise.allSettled([run, j.done]).then(() => guards.delete(j.messageId));
      return run;
    },
    sessionId: () => chat,
    newChat() {
      sessions.clearPending(chat);
      sessions.delete(chat);
      jobs.reset(chat);
      pending.clear();
      memory.end(chat);
      prefs.reset();
      chat = newSessionId(newId);
      return chat;
    },
    onPreferenceEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    confirmPreference: (id) => prefs.confirm(id),
    dismissPreference: (id) => prefs.dismiss(id),
    undoPreference: () => prefs.undo(),
    async confirmContact(id, name) {
      const card = pending.take(id);
      if (!card) return { ok: false, line: contactLines.expired };
      const fullAddress = (await displaySettings(o.platform)).alwaysFullAddress;
      const r = await saveContact(o.platform, { name: name ?? card.name, address: card.address }, { ...(card.ctx ? { ctx: card.ctx } : {}), sessionSaved: jobs.savedIn(card.sessionId), fullAddress });
      if (r.saved) jobs.noteSaved(card.sessionId);
      return { ok: r.saved !== null, line: r.line };
    },
    dismissContact: (id) => pending.drop(id),
    // The previous pipeline refuses loosening and never shows a safety card.
    confirmSafety: async () => ({ ok: false, line: safetyLines.expired }),
    dismissSafety: () => false,
    warm: () => agent.warm(),
  };
}

/**
 * The new pipeline (harness v2) wired with all real app capabilities:
 *   - Real data via Platform (realData.ts), NEAR over Tor via platformTransport, v2 models via AssetSource
 *   - Real PreferenceProvider (pref worker extractor -> currency/account preferences & events)
 *   - Real stricter-only safety settings (appSafety.ts) + always_full_address flag
 *   - Real recipientOrigin badge on drafts added from chat
 */
export function createAppAgentV2(o: AppAgentOptions): AppAgent {
  /** Each session's last attachment handle, to dismiss the record Rust keeps for payments (spec §2.2.10). */
  const docHandles = new Map<string, string>();
  const newId = o.newId ?? (() => globalThis.crypto.randomUUID());
  const wallets = () => o.platform.wallet.listWallets();
  const store: NonNullable<Platform["preferences"]> = o.platform.preferences ?? {
    get: async () => ({}),
    set: async () => {
      throw new Error("preferences are not available");
    },
    clear: async () => {
      throw new Error("preferences are not available");
    },
  };
  // The extractor reads a message in its own worker as soon as the message arrives, in parallel with the
  // turn (analysis only: it saves nothing). The provider reuses that result for the same text once the
  // turn's checks have passed; a blocked message's analysis is dropped.
  const early = new Map<string, Promise<PrefSuggestion[]>>();
  const analyzeEarly = (text: string) => {
    const p = o.extractor.analyze(text);
    p.catch(() => {}); // a failure is reported when the provider uses it
    early.set(text, p);
  };
  const extractor: Extractor = {
    analyze: async (text) => {
      const started = early.get(text);
      early.delete(text);
      const found = await within(started ?? o.extractor.analyze(text), o.extractorTimeoutMs ?? EXTRACTOR_TIMEOUT_MS);
      if (found === null) throw new Error("the preference extractor didn't answer in time");
      return found;
    },
  };
  const prefs = new PreferenceProvider({ extractor, store, wallets });
  const listeners = new Set<(e: AppPrefEvent) => void>();
  const emit = (e: AppPrefEvent) => {
    for (const l of listeners) {
      try {
        l(e);
      } catch {
        // listener failure does not fail the turn
      }
    }
  };
  const emitEvents = (events: readonly PrefEvent[], inReply: boolean) => {
    for (const e of events) emit({ ...e, inReply: inReply && e.type === "saved", note: e.type === "saved" ? savedCurrencyLine(e.value) : null });
  };
  // Events outside a turn (confirm, undo); a turn's own events are emitted with its reply (prefs.extract).
  prefs.onChange((e) => emitEvents([e], false));

  const contactSignal = o.extractor.contactSignal
    ? async (text: string) => {
        const r = await within(o.extractor.contactSignal!(text), o.extractorTimeoutMs ?? EXTRACTOR_TIMEOUT_MS);
        if (r === null) throw new Error("the preference extractor didn't answer in time");
        return r;
      }
    : undefined;
  const savedFromChat = new Map<string, number>();
  let lastAppTrace: TurnTraceStep[] = [];

  // The agent's checks see the sending wallet's own signed limit (appLimit.ts). Turns run one at a time
  // (the queue below), so one turn's wallet is the only one; the limit is read once per wallet per turn.
  let turnWallet: string | null = null;
  let turnLimit: Promise<string | null> | null = null;
  const forWallet = (wallet: string | null | undefined) => {
    if ((wallet ?? null) === turnWallet && turnLimit) return;
    turnWallet = wallet ?? null;
    turnLimit = walletLimitEth(o.platform, turnWallet);
  };
  // Property access only, never spread: in the app the platform is a Comlink proxy whose methods are not own keys.
  const config = async () => withWalletLimit(await o.platform.security.config(), await (turnLimit ?? Promise.resolve(null)));
  const security = new Proxy(o.platform.security, { get: (t, k) => (k === "config" ? config : Reflect.get(t, k)) });
  const agentPlatform = new Proxy(o.platform, { get: (t, k) => (k === "security" ? security : Reflect.get(t, k)) });

  const agent = createPipelineAgentV2({
    platform: agentPlatform,
    assets: o.assets,
    ...(o.transport ? { transport: o.transport } : {}),
    ...(o.wasmPaths ? { wasmPaths: o.wasmPaths } : {}),
    ...(o.timezone ? { timezone: o.timezone } : {}),
    ...(o.taggerOnly !== undefined ? { taggerOnly: o.taggerOnly } : {}),
    ...(o.onStage ? { onStage: o.onStage } : {}),
    ...(contactSignal ? { contactSignal } : {}),
    sessionSaved: (sid) => savedFromChat.get(sid) ?? 0,
  });
  let current = newSessionId(newId);
  let queue: Promise<unknown> = Promise.resolve();
  const pending = new PendingContacts(newId);
  const pendingSafety = new PendingCards<PendingSafetyCard>();
  const pendingAlerts = new PendingCards<{ id: string; createdAt: number; card: AlertCardAction }>();
  // English words for the likely-phrase check, read once from the intent model's tokenizer. If it
  // can't be read the check still runs, without its typo rule.
  let english: Promise<ReadonlySet<string> | undefined> | null = null;
  const englishOnce = () => (english ??= o.assets.json("models/tokenizer_v2.json").then(englishWords, () => undefined));
  // Dictionary for splitGlued (glued.ts), read once. If it can't be read nothing is split.
  let glueWords: Promise<ReadonlySet<string>> | null = null;
  const glueWordsOnce = () =>
    (glueWords ??= Promise.all([o.assets.json("models/tokenizer_v2.json"), o.assets.json("config/tagger_config_v2.json")]).then(
      ([tok, cfg]) => glueDictionary(tok, cfg),
      () => new Set<string>(),
    ));
  /** Plus the address-book names, so "send0.1ethtoananya" splits for a saved Ananya. Locked or absent: none. */
  const splitWords = async (): Promise<ReadonlySet<string>> => {
    const rows = (await o.platform.contacts?.list().catch(() => [])) ?? [];
    return new Set([...(await glueWordsOnce()), ...rows.flatMap((c) => c.name.toLowerCase().split(/\s+/))]);
  };

  async function turn(m: AppMessage, signal?: AbortSignal): Promise<AppTurn> {
    if (signal?.aborted) throw new DOMException("Turn aborted", "AbortError");
    forWallet(m.ctx?.wallet);
    const t0 = Date.now();
    const msgId = newId();
    const rawText = m.text ?? "";
    const preTrace: TurnTraceStep[] = [];
    const postTrace: TurnTraceStep[] = [];
    lastAppTrace = [];

    // Words typed without spaces ("send0.1ETHtoBob") are split before anything reads them: the tagger
    // and toLlm() only find whole words (glued.ts). A message with a secret goes on as typed, and the
    // turn blocks it on the original text.
    const secretFound = scrubSecrets(rawText).found.length > 0;
    const text = secretFound ? rawText : splitGlued(rawText, await splitWords());

    // A likely recovery phrase, even mistyped (goal seed-typo-guard), or part of one of any length
    // (goal partial-seed-guard), is stopped before anything else runs: nothing is sent, kept or
    // classified. Many typos, or 8+ words of a phrase: blocked, no way around. Otherwise held, and the
    // user can send it anyway. A phrase the strict check catches is left to the turn, which blocks it
    // with no way around. Checked on the split text, so a phrase typed without spaces is found too.
    if (!secretFound) {
      const tPhrase0 = Date.now();
      const english = await englishOnce();
      const typoLevel = likelyPhraseLevel(text, english);
      const exposure = phraseExposure(text, english);
      const partial = exposure.level === "block" && typoLevel !== "block";
      const level: PhraseLevel | null = typoLevel === "block" || exposure.level === "block" ? "block" : (typoLevel ?? exposure.level);
      preTrace.push({
        label: "App Guard · Recovery-phrase typo check",
        ms: Date.now() - tPhrase0,
        category: "security",
        status: level === "block" || (level === "hold" && !m.confirmedNotPhrase) ? "blocked" : "ok",
        failed: false,
        summary: level ? `level=${level}${m.confirmedNotPhrase ? " (bypassed by user confirmation)" : ""}` : "clean · not a mnemonic",
        input: { chars: rawText.length, confirmedNotPhrase: Boolean(m.confirmedNotPhrase) },
        output: { level, typoLevel, partialRun: exposure.run },
      });
      if (level === "block" || (level === "hold" && !m.confirmedNotPhrase)) {
        lastAppTrace = preTrace;
        return { response: phraseResponse(m.sessionId, msgId, level, Date.now() - t0, partial), notes: [], recipientOrigin: null };
      }
    }
    // The model can't see saved settings, so a question about them is answered here. Checks failed → the turn blocks it.
    if (asksForSettings(text)) {
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        lastAppTrace = preTrace;
        const reply = await settingsText(o.platform, wallets, gate.cfg.policy.maxValueEth);
        return { response: fixedAnswer(m.sessionId, msgId, SETTINGS_READ_RULE, reply, gate, Date.now() - t0), notes: [], recipientOrigin: null };
      }
    }
    // "What is my spending limit?": answered from the limit the checks use (the wallet's own, else the global).
    // In the app (tagger-only) no intent classifier runs, so the model would otherwise answer it blind.
    const limitWallet = async () => m.ctx?.wallet ?? (o.platform.preferences ? (await defaultAccountContext(await o.platform.preferences.get(), wallets).catch(() => null))?.wallet : null) ?? null;
    if (asksForLimit(text)) {
      const wallet = await limitWallet();
      forWallet(wallet);
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        lastAppTrace = preTrace;
        return { response: fixedAnswer(m.sessionId, msgId, LIMIT_RULE, limitLines.current(gate.cfg.policy.maxValueEth, wallet), gate, Date.now() - t0), notes: [], recipientOrigin: null };
      }
    }
    // "Set my spending limit to 0.02 ETH": a PIN card, saved by the UI through Rust. Checks failed → the turn blocks it.
    const limitReq = parseLimitRequest(text);
    if (limitReq) {
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        const wallet = await limitWallet();
        const r = await limitRequest(o.platform, limitReq, wallet);
        if (r.card) emit({ type: "limit_pending", item: { ...r.card, id: newId() }, inReply: false, note: null });
        lastAppTrace = preTrace;
        return { response: fixedAnswer(m.sessionId, msgId, LIMIT_RULE, r.line, gate, Date.now() - t0), notes: [], recipientOrigin: null };
      }
    }
    // What kind of message this is (config/chat_svm.json), once, for the P&L and price-alert steps below.
    // Never with an attachment, and never for a payment-link request (the turn's payment-link path owns
    // those: "payment request 0.01 eth for my profit share" is not a P&L question).
    const chatIntent =
      o.extractor.chatIntent && m.attachment === undefined && text.length <= GATE_MAX_CHARS && !wantsPaymentLink(text)
        ? await within(o.extractor.chatIntent(text), o.extractorTimeoutMs ?? EXTRACTOR_TIMEOUT_MS).catch(() => null)
        : null;
    // "Am I in profit on ETH?": answered from the P&L the screens show (appPnl.ts), never by the model.
    // Whole-message only (no payment words); the account is the one in use.
    if (m.ctx?.from && isPnlQuestion(chatIntent, text)) {
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        lastAppTrace = preTrace;
        return { response: fixedAnswer(m.sessionId, msgId, PNL_RULE, await answerPnl(o.platform, m.ctx.from, text), gate, Date.now() - t0), notes: [], recipientOrigin: null };
      }
    }
    // "Alert me if ETH drops below 1500": the model said it's about alerts, and code read what to do
    // (prefs/alerts.ts); anything code can't act on goes to the turn. A change is only a card here.
    const alertAsk = o.platform.priceAlerts ? readAlert(text, chatIntent) : null;
    if (alertAsk && o.platform.priceAlerts) {
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        const r = await alertReply(alertAsk, { alerts: o.platform.priceAlerts, prices: o.platform.prices });
        if (r.card) emit({ type: "alert_pending", item: { id: pendingAlerts.put({ id: newId(), createdAt: Date.now(), card: r.card }).id, label: r.card.label }, inReply: false, note: null });
        lastAppTrace = preTrace;
        return { response: fixedAnswer(m.sessionId, msgId, ALERT_RULE, r.line, gate, Date.now() - t0), notes: [], recipientOrigin: null };
      }
    }
    // Explicit personal reminders are handled by the isolated native helper, never by an LLM promise.
    // The helper owns persistence, its login-time daemon and OS notification delivery while PAWS is closed.
    const reminder = o.platform.reminders ? readReminder(text, o.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone) : null;
    if (reminder && o.platform.reminders) {
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        const line = "question" in reminder ? reminder.question : await saveReminder(reminder, o.platform.reminders);
        lastAppTrace = preTrace;
        return { response: fixedAnswer(m.sessionId, msgId, REMINDER_RULE, line, gate, Date.now() - t0), notes: [], recipientOrigin: null };
      }
    }
    let safetyParsed = parseSafetyStatements(text);
    // The patterns missed it, but the model may read it as a loosening ("tone down the alerts"): the whole
    // message becomes one statement. The model can't tell "keep showing the full address" from "stop
    // showing it", so the direction is code's: an on/off warning needs a loosening word (LOOSEN_CUE), an
    // amount is compared with the saved limit, and only a card is kept (an "already off" goes to the turn).
    let fromModel = false;
    if (!safetyParsed.statements.length && o.extractor.safetyLoosen && MAY_LOOSEN.test(text) && !ASKS_QUESTION.test(text) && text.length <= GATE_MAX_CHARS) {
      const loosen = await within(o.extractor.safetyLoosen(text), o.extractorTimeoutMs ?? EXTRACTOR_TIMEOUT_MS).catch(() => null);
      const statement = loosen ? modelLoosening(text) : null;
      if (statement && (statement.kind === "set_threshold" || LOOSEN_CUE.test(text))) {
        safetyParsed = { ...safetyParsed, statements: [statement], remainder: "" };
        fromModel = true;
      }
    }
    const safetyNotes: string[] = [];
    let turnText = text;

    if (safetyParsed.statements.length > 0 && text.length <= GATE_MAX_CHARS) {
      const tSafe0 = Date.now();
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        const cards: SafetyChange[][] = [];
        const applied = await applySafetyStatements(o.platform, safetyParsed.statements, gate.cfg.policy.maxValueEth, cards);
        // Nothing was saved for a loosening, so dropping its line is safe; the turn answers the message as before.
        const untrusted = fromModel && !cards.length && safetyParsed.statements[0]?.kind === "loosen";
        if (!untrusted) {
          safetyNotes.push(...applied);
          for (const options of cards) emit({ type: "safety_pending", item: pendingSafety.put({ id: newId(), createdAt: Date.now(), options }), inReply: false, note: null });
          preTrace.push({
            label: "App Safety · Inline safety preference updates",
            ms: Date.now() - tSafe0,
            category: "memory",
            status: "ok",
            failed: false,
            summary: `${applied.length} rule(s) saved`,
            input: safetyParsed.statements,
            output: { applied, remainder: safetyParsed.remainder },
          });
          if (!safetyParsed.remainder) {
            const fullAddress = (await displaySettings(o.platform)).alwaysFullAddress;
            const response = fixedAnswer(m.sessionId, msgId, "safety.from_chat", applied.join("\n"), gate, Date.now() - t0);
            lastAppTrace = preTrace;
            return { response, notes: [], recipientOrigin: null, fullAddress };
          }
          turnText = safetyParsed.remainder;
        }
      }
    }

    // The preference extractor starts now, on the user's own words, while the turn runs. A message with
    // a secret is never given to it.
    const prefEligible = !scrubSecrets(rawText).found.length;
    if (prefEligible) analyzeEarly(turnText);

    let ctx = m.ctx ?? null;
    if (!ctx && o.platform.preferences) {
      ctx = await defaultAccountContext(await o.platform.preferences.get(), wallets).catch(() => null);
    }
    forWallet(ctx?.wallet);

    lastAppTrace = [...preTrace];
    if (signal?.aborted) {
      early.delete(turnText);
      throw new DOMException("Turn aborted", "AbortError");
    }

    // Documents (spec document-attachments §2.2.4): only Rust's handle; the extraction is taken from Rust once.
    let document: { docKey: string; extraction: unknown } | undefined;
    if (m.attachment !== undefined) {
      const att = Attachment.safeParse(m.attachment);
      if (!att.success) return { response: attachmentRefused(m.sessionId, msgId, "doc.attachment_shape", attachmentLines.invalid), notes: [], recipientOrigin: null };
      if (!o.platform.documents) return { response: attachmentRefused(m.sessionId, msgId, "doc.unavailable", attachmentLines.unavailable), notes: [], recipientOrigin: null };
      const taken = await o.platform.documents.take(att.data.handle, m.sessionId).catch(() => null);
      if (!taken) return { response: attachmentRefused(m.sessionId, msgId, "doc.handle_invalid", attachmentLines.expired), notes: [], recipientOrigin: null };
      document = taken;
      docHandles.set(m.sessionId, att.data.handle);
    }

    let response: HarnessResponse;
    try {
      response = await agent.handleMessage(
        {
          sessionId: m.sessionId,
          messageId: msgId,
          text: turnText,
          ...(ctx ? { ctx } : {}),
          ...(m.localModel ? { localModel: m.localModel } : {}),
          ...(document ? { document } : {}),
        },
        signal ? { signal } : undefined,
      );
    } catch (e) {
      if (signal?.aborted || (e instanceof Error && e.name === "AbortError")) {
        early.delete(turnText);
        lastAppTrace = [...preTrace, ...(agent.lastTrace?.() ?? [])];
      }
      throw e;
    }
    if (signal?.aborted) {
      early.delete(turnText);
      lastAppTrace = [...preTrace, ...(agent.lastTrace?.() ?? [])];
      throw new DOMException("Turn aborted", "AbortError");
    }
    // Contacts from chat wait for their approval card (goal contact-approval): saved only by confirmContact.
    const newCandidates = agent.takeContactCandidates();
    for (const c of newCandidates) {
      emit({ type: "contact_pending", item: pending.add(m.sessionId, c, ctx ?? undefined), inReply: false, note: null });
    }
    if (newCandidates.length > 0) {
      postTrace.push({
        label: "App Contact Cards · Queued approval cards",
        ms: 0,
        category: "memory",
        status: "ok",
        failed: false,
        summary: `${newCandidates.length} contact card(s) emitted`,
        input: null,
        output: newCandidates,
      });
    }

    // Preferences are saved only when the message itself passed the turn's checks. A turn that failed
    // only because the model couldn't be reached keeps them; its analysis already ran during the turn.
    const prefNotes: string[] = [];
    const messageRefused =
      response.kind === "blocked" ||
      (response.kind === "error" && response.code !== "llm_unreachable") ||
      Boolean(response.audit.intent?.input_flags.includes("contains_secret"));
    if (prefEligible && !messageRefused) {
      const tPref0 = Date.now();
      const run = prefs.extract(turnText);
      const events = await within(run.catch(() => null), o.prefWaitMs ?? 0);
      if (events) {
        emitEvents(events, true);
        prefNotes.push(...events.flatMap((e) => (e.type === "saved" ? [savedCurrencyLine(e.value)] : [])));
      } else {
        void run.then((later) => emitEvents(later, false)).catch(() => {}); // the extractor's failure doesn't fail the turn
      }
      postTrace.push({
        label: "App Preferences · Background extractor (started with the message)",
        ms: Date.now() - tPref0,
        category: "memory",
        status: "ok",
        failed: false,
        summary: prefNotes.length ? prefNotes.join("; ") : events ? "no preference in this message" : "still running; results follow as a notice",
        input: { outcome: response.kind },
        output: { notes: prefNotes },
      });
    } else {
      early.delete(turnText); // the analysis is dropped: nothing from this message is saved
    }

    const tDisp0 = Date.now();
    const fullAddress = (await displaySettings(o.platform)).alwaysFullAddress;
    const origin =
      response.kind === "draft" && response.review.recipient
        ? await recipientOrigin(response.review.recipient.address, o.platform.contacts, o.platform.contactOrigins)
        : null;
    postTrace.push({
      label: "App Display · Address & contact-origin check",
      ms: Date.now() - tDisp0,
      category: "data",
      status: "ok",
      failed: false,
      summary: `alwaysFullAddress=${fullAddress} · origin=${origin ?? "none"}`,
      input: null,
      output: { alwaysFullAddress: fullAddress, recipientOrigin: origin, safetyPreferencesActive: true },
    });
    lastAppTrace = [...preTrace, ...(agent.lastTrace?.() ?? []), ...postTrace];

    return { response, notes: [...safetyNotes, ...prefNotes], recipientOrigin: origin, fullAddress };
  }

  return {
    handleMessage(message, opts) {
      const run = queue.then(() => turn(message, opts?.signal));
      queue = run.catch(() => {});
      return run;
    },
    sessionId: () => current,
    newChat() {
      agent.reset(current);
      const handle = docHandles.get(current);
      if (handle) void o.platform.documents?.dismiss(handle).catch(() => {});
      docHandles.delete(current);
      prefs.reset();
      pending.clear();
      pendingSafety.clear();
      pendingAlerts.clear();
      savedFromChat.delete(current);
      lastAppTrace = [];
      current = newSessionId(newId);
      return current;
    },
    onPreferenceEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    confirmPreference: (id) => prefs.confirm(id),
    dismissPreference: (id) => prefs.dismiss(id),
    undoPreference: () => prefs.undo(),
    // The card's Save: every rule runs again on these exact values (saveContact, as the previous agent).
    async confirmContact(id, name) {
      const card = pending.take(id);
      if (!card) return { ok: false, line: contactLines.expired };
      const fullAddress = (await displaySettings(o.platform)).alwaysFullAddress;
      const r = await saveContact(o.platform, { name: name ?? card.name, address: card.address }, { ...(card.ctx ? { ctx: card.ctx } : {}), sessionSaved: savedFromChat.get(card.sessionId) ?? 0, fullAddress });
      if (r.saved) savedFromChat.set(card.sessionId, (savedFromChat.get(card.sessionId) ?? 0) + 1);
      return { ok: r.saved !== null, line: r.line };
    },
    dismissContact: (id) => pending.drop(id),
    async confirmSafety(id, choice = 0) {
      const option = pendingSafety.take(id)?.options[choice];
      return option ? confirmSafetyChange(o.platform, option) : { ok: false, line: safetyLines.expired };
    },
    dismissSafety: (id) => pendingSafety.drop(id),
    async confirmAlert(id) {
      const p = pendingAlerts.take(id);
      if (!p || !o.platform.priceAlerts) return { ok: false, line: alertLines.expired };
      return confirmAlertCard(p.card, o.platform.priceAlerts);
    },
    dismissAlert: (id) => pendingAlerts.drop(id),
    warm: () => agent.warm(),
    async markDocumentBroadcast(sessionId, docId, txHash) {
      (await agent.documents()).broadcast(sessionId, docId, txHash);
    },
    async markDocumentOutcome(sessionId, docId, outcome) {
      (await agent.documents()).outcome(sessionId, docId, outcome);
    },
    async dismissDocument(sessionId, docId) {
      (await agent.documents()).dismiss(sessionId, docId);
      const handle = docHandles.get(sessionId);
      if (handle) await o.platform.documents?.dismiss(handle).catch(() => {});
      docHandles.delete(sessionId);
    },
    lastIntent: () => agent.lastIntent(),
    lastTrace: () => lastAppTrace,
  };
}
