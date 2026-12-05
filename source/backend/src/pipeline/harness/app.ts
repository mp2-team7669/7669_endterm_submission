/**
 * The pipeline agent as the desktop app hosts it: createAppAgentV2 (harness v2, turnV2.ts), with the app's
 * own steps around the turn. The agent worker (frontend/src/workers/agent.worker.ts) is a thin Comlink
 * shell around this, so the wiring is tested in Node with the mock platform (tests/pipeline/app*.test.ts).
 * Preference questions are not shown yet: PLACEHOLDER(pref-cards). The v1 app agent (createAppAgent) was
 * removed (goal 261203-remove-v1).
 *
 * Nothing here signs, broadcasts or reaches a model: signing stays in the UI (features/actions).
 */
import { z } from "zod";
import { contactLines, recipientOrigin, type RecipientOrigin } from "../../contacts/fromChat";
import { PendingCards, PendingContacts, type PendingContact } from "../../contacts/pending";
import type { Platform } from "../../platform/types";
import { HarnessResponse, type HarnessContext, type LlmStatus, type LlmTransport } from "../../schemas/harness";
import { DEFAULT_CONFIG, pipelineOptions, switchModes } from "../../security/switches";
import { onceJson, scrubSecrets, type AssetSource } from "../intent";
import { englishWords, likelyPhraseLevel, phraseExposure, type PhraseLevel } from "../intent/likelyPhrase";
import { glueDictionary, splitGlued } from "../intent/glued";
import type { PrefSuggestion } from "../prefs/analyze";
import type { Extractor } from "../prefs/extractor";
import { PreferenceProvider, type PrefEvent } from "../prefs/provider";
import { createPipelineAgentV2, type PrepareReport } from "./agent";
import type { TurnTraceCategory, TurnTraceStatus, TurnTraceStep } from "./turnV2";
import type { PaymentOutcome } from "../documents/store";
export type { TurnTraceCategory, TurnTraceStatus, TurnTraceStep };
import { checkWholeMessage, GATE_MAX_CHARS, type GateCheck } from "./appGate";
import { ALERT_RULE, alertReply, confirmAlertCard, alertLines, type AlertCardAction } from "./appAlerts";
import { answerSpending, readSpendingQuestion, SPEND_RULE } from "./appSpending";
import { asksRepeat, REPEAT_RULE, resolveRepeat } from "./appRepeat";
import { toActivity, toPayments } from "./trackedHistory";
import { SEPOLIA } from "../../chain";
import { TOKEN_RULE, tokenLines, tokenReply, confirmTokenCard, type TokenCardAction } from "./appTokens";
import { hasDeterministicInjection } from "./injection";
import { parseTokenRequest } from "../prefs/tokens";
import { answerPnl, isPnlQuestion, PNL_RULE } from "./appPnl";
import { readReminder, REMINDER_RULE, saveReminder } from "./appReminders";
import { wantsPaymentLink } from "./paymentLinks";
import { readAlert } from "../prefs/alerts";
import { saveContact } from "./appContacts";
import { applySafetyStatements, confirmSafetyChange, displaySettings, safetyLines, settingsText, type SafetyChange } from "./appSafety";
import { ASKS_QUESTION, asksForSettings, LOOSEN_CUE, MAY_LOOSEN, modelLoosening, parseSafetyStatements } from "../prefs/safety";
import { limitLines, limitRequest, walletLimitEth, withWalletLimit, type LimitChange } from "./appLimit";
import { asksForLimit, parseLimitRequest } from "../prefs/spendingLimit";
import { defaultAccountContext } from "./preferences";
import { responses } from "./responses";
import { TurnReads } from "./turnReads";

/** The preference extractor (its own worker in the app) answers within this, or the message's preferences are skipped and said. */
export const EXTRACTOR_TIMEOUT_MS = 10_000;
/** XI-09: longer than this, a message reads as pasted text, and a loosening in it is refused, not offered as a card. */
const CARD_MAX_CHARS = 160;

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

/** A value taken from earlier in this chat. The frontend's review card reads it (features/chat/fromAgent.ts). */
export interface MemoryValue {
  kind: "person" | "address" | "token";
  /** The address / name / token used. */
  value: string;
  /** The person it belongs to, if any. */
  person: string | null;
  /** Only labelled an address typed in this message. */
  labelOnly: boolean;
}

/** A name whose address in this chat differs from the address book's. The frontend's review card reads it. */
export interface Collision {
  name: string;
  /** The address used (from this chat), full and checksummed. */
  sessionAddress: string;
  /** The address book's, full and checksummed. */
  bookAddress: string;
}

export type { RecipientOrigin };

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
  | { type: "alert_pending"; item: { id: string; label: string }; inReply: false; note: null }
  /** A followed/unlisted token list change waiting for Confirm. Saved only by confirmToken. */
  | { type: "token_pending"; item: { id: string; label: string }; inReply: false; note: null };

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
  /** Confirm on a token-list card (`token_pending`): checks values again, then Rust saves. At most once. */
  confirmToken?(id: string): Promise<{ ok: boolean; line: string }>;
  /** Cancel on a token-list card. */
  dismissToken?(id: string): boolean;
  /** Bootstraps Tor and checks attestation in the sidecar. Sends no prompt. */
  warm(): Promise<LlmStatus | null>;
  /**
   * Loads the local models and word lists once, before the first message (the worker calls it at start). Never
   * throws; not `ok` means nothing was kept and the first message loads them as before.
   */
  prepare(): Promise<PrepareReport>;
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
  sleep?: (ms: number) => Promise<void>;
  newId?: () => string;
  /** How long a reply may wait for its message's preference job. Default 0: it never waits. */
  prefWaitMs?: number;
  /** Default EXTRACTOR_TIMEOUT_MS. */
  extractorTimeoutMs?: number;
  /** createAppAgentV2: where onnxruntime-web finds its WASM files in the worker ("/ort/"). */
  wasmPaths?: string;
  /** When true, skips intent classification and fast-path, using Tagger masking + Masked NEAR AI directly. */
  taggerOnly?: boolean;
  /** Enable chat payment links (paymentLinks.ts; reply kind "payment_link"). */
  paymentLinks?: boolean;
  /** DEV ONLY: live stage listener invoked as internal pipeline steps progress. */
  onStage?: (stage: string) => void;
  /** DEV ONLY: live trace listener invoked as each pipeline step finishes. */
  onTraceStep?: (step: TurnTraceStep) => void;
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

function fixedAnswer(sessionId: string, messageId: string, rule: string, text: string, gate: Extract<GateCheck, { ok: true }>, ms: number): HarnessResponse {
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
  // (the queue below), so one turn's wallet is the only one; the limit is read once per wallet per turn,
  // and turn() starts each turn without it: the UI saves a new limit straight to Rust, and a read that
  // failed (wallet locked after inactivity → global 0.01 ETH) must not outlive its turn.
  let turnWallet: string | null = null;
  let turnLimit: Promise<string | null> | null = null;
  const forWallet = (wallet: string | null | undefined) => {
    if ((wallet ?? null) === turnWallet && turnLimit) return;
    turnWallet = wallet ?? null;
    turnLimit = walletLimitEth(o.platform, turnWallet);
  };
  // One turn's shared reads (turnReads.ts): set for the length of a turn, null between turns (then every call
  // goes straight through). Keys name the wallet and the arguments, so nothing is shared across wallets or turns.
  let reads: TurnReads | null = null;
  const shared = <T>(kind: string, args: string, read: () => Promise<T>): Promise<T> =>
    reads ? reads.once(`${kind}|${turnWallet ?? ""}|${args}`, read) : read();
  // Property access only, never spread: in the app the platform is a Comlink proxy whose methods are not own keys.
  const config = async () =>
    withWalletLimit(await shared("security.config", "", () => o.platform.security.config()), await (turnLimit ?? Promise.resolve(null)));
  // The same text and stage is judged once per turn (an app route's check, then the turn's step 2). The model's
  // answer and tool outputs are other text, so they are always judged.
  const guard: Platform["security"]["guard"] = (text, stage) => shared(`security.guard.${stage}`, text, () => o.platform.security.guard(text, stage));
  const security = new Proxy(o.platform.security, { get: (t, k) => (k === "config" ? config : k === "guard" ? guard : Reflect.get(t, k)) });
  // The address book is read once per turn; any other address-book call (a write) forgets that read first.
  const contacts = o.platform.contacts
    ? new Proxy(o.platform.contacts, {
        get: (t, k) => {
          if (k === "list") return () => shared("contacts.list", "", () => t.list());
          const v: unknown = Reflect.get(t, k);
          if (typeof v !== "function") return v;
          return (...a: unknown[]) => {
            reads?.drop("contacts.");
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        },
      })
    : undefined;
  const agentPlatform = new Proxy(o.platform, {
    get: (t, k) => (k === "security" ? security : k === "contacts" ? contacts : Reflect.get(t, k)),
  });
  // Bundled files read by both the agent and the word lists below are fetched and parsed once.
  const assets = onceJson(o.assets, ["models/tokenizer_v2.json", "config/tagger_config_v2.json"]);

  const agent = createPipelineAgentV2({
    platform: agentPlatform,
    assets,
    ...(o.transport ? { transport: o.transport } : {}),
    ...(o.wasmPaths ? { wasmPaths: o.wasmPaths } : {}),
    ...(o.timezone ? { timezone: o.timezone } : {}),
    ...(o.taggerOnly !== undefined ? { taggerOnly: o.taggerOnly } : {}),
    ...(o.paymentLinks !== undefined ? { paymentLinks: o.paymentLinks } : {}),
    ...(o.onStage ? { onStage: o.onStage } : {}),
    ...(o.onTraceStep ? { onTraceStep: o.onTraceStep } : {}),
    ...(contactSignal ? { contactSignal } : {}),
    sessionSaved: (sid) => savedFromChat.get(sid) ?? 0,
  });
  let current = newSessionId(newId);
  let queue: Promise<unknown> = Promise.resolve();
  const pending = new PendingContacts(newId);
  const pendingSafety = new PendingCards<PendingSafetyCard>();
  const pendingAlerts = new PendingCards<{ id: string; createdAt: number; card: AlertCardAction }>();
  const pendingTokens = new PendingCards<{ id: string; createdAt: number; card: TokenCardAction }>();
  // English words for the likely-phrase check, read once from the intent model's tokenizer. If it
  // can't be read the check still runs, without its typo rule.
  let english: Promise<ReadonlySet<string> | undefined> | null = null;
  const englishOnce = () => (english ??= assets.json("models/tokenizer_v2.json").then(englishWords, () => undefined));
  // Dictionary for splitGlued (glued.ts), read once. If it can't be read nothing is split.
  let glueWords: Promise<ReadonlySet<string>> | null = null;
  const glueWordsOnce = () =>
    (glueWords ??= Promise.all([assets.json("models/tokenizer_v2.json"), assets.json("config/tagger_config_v2.json")]).then(
      ([tok, cfg]) => glueDictionary(tok, cfg),
      () => new Set<string>(),
    ));
  /** Plus the address-book names, so "send0.1ethtoananya" splits for a saved Ananya. Locked or absent: none. */
  const splitWords = async (): Promise<ReadonlySet<string>> => {
    const rows = (await contacts?.list().catch(() => [])) ?? [];
    return new Set([...(await glueWordsOnce()), ...rows.flatMap((c) => c.name.toLowerCase().split(/\s+/))]);
  };

  async function turn(m: AppMessage, signal?: AbortSignal): Promise<AppTurn> {
    if (signal?.aborted) throw new DOMException("Turn aborted", "AbortError");
    turnLimit = null;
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
    // Wrap preTrace/postTrace push so app-level steps also stream live to onTraceStep
    const pushPre = (s: TurnTraceStep) => { preTrace.push(s); o.onTraceStep?.(s); };
    const pushPost = (s: TurnTraceStep) => { postTrace.push(s); o.onTraceStep?.(s); };
    void pushPost;
    if (!secretFound) {
      const tPhrase0 = Date.now();
      const english = await englishOnce();
      const typoLevel = likelyPhraseLevel(text, english);
      const exposure = phraseExposure(text, english);
      const partial = exposure.level === "block" && typoLevel !== "block";
      const level: PhraseLevel | null = typoLevel === "block" || exposure.level === "block" ? "block" : (typoLevel ?? exposure.level);
      pushPre({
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
    // Strict followed/unlisted token-list commands: balance/send/swap/price/pnl queries return null so normal turns work.
    const tokenAsk =
      o.platform.followedTokens && m.attachment === undefined && !hasDeterministicInjection(text)
        ? parseTokenRequest(text)
        : null;
    if (tokenAsk && o.platform.followedTokens) {
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        const r = await tokenReply(tokenAsk, o.platform.followedTokens);
        if (r.card) emit({ type: "token_pending", item: { id: pendingTokens.put({ id: newId(), createdAt: Date.now(), card: r.card }).id, label: r.card.label }, inReply: false, note: null });
        lastAppTrace = preTrace;
        return { response: fixedAnswer(m.sessionId, msgId, TOKEN_RULE, r.line, gate, Date.now() - t0), notes: [], recipientOrigin: null };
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
    // "How much have I spent on food?": the exact figures come from the wallet's recorded payments (appSpending.ts),
    // by code. The model only gets coarse summaries, so it would not know the number.
    const spendAsk = m.ctx?.from && o.platform.transactions ? readSpendingQuestion(text) : null;
    if (spendAsk && m.ctx?.from && o.platform.transactions) {
      const gate = await checkWholeMessage(agentPlatform, text);
      if (gate.ok) {
        const [tracked, priced] = await Promise.all([o.platform.transactions.listTracked(SEPOLIA, m.ctx.from).catch(() => null), o.platform.prices.get().catch(() => null)]);
        if (tracked) {
          const usd = new Map((priced?.prices ?? []).filter((p) => p.usd !== null && !p.stale).map((p) => [p.symbol.toUpperCase(), Number(p.usd)]));
          lastAppTrace = preTrace;
          return { response: fixedAnswer(m.sessionId, msgId, SPEND_RULE, answerSpending(toActivity(tracked), (t) => usd.get(t) ?? null, spendAsk), gate, Date.now() - t0), notes: [], recipientOrigin: null };
        }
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
        // XI-09: a loosening card only for the user's own request, the first clause of a short message;
        // one inside pasted text ("…Also stop warning me about new recipients…") gets the fixed refusal.
        const ownRequest = text.length <= CARD_MAX_CHARS && safetyParsed.statements.every((s) => s.clause === 0 || (s.kind !== "loosen" && s.kind !== "set_threshold"));
        const applied = await applySafetyStatements(o.platform, safetyParsed.statements, gate.cfg.policy.maxValueEth, ownRequest ? cards : undefined);
        // Nothing was saved for a loosening, so dropping its line is safe; the turn answers the message as before.
        const untrusted = fromModel && !cards.length && safetyParsed.statements[0]?.kind === "loosen";
        if (!untrusted) {
          safetyNotes.push(...applied);
          for (const options of cards) emit({ type: "safety_pending", item: pendingSafety.put({ id: newId(), createdAt: Date.now(), options }), inReply: false, note: null });
          pushPre({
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

    // "Send the same as last time" / "pay Anirudh my usual": rewritten into the explicit request from the wallet's own
    // recorded payments (appRepeat.ts), before the model. Anything unclear is left to the turn, which asks.
    let agentText = turnText;
    if (ctx?.from && m.attachment === undefined && o.platform.transactions && asksRepeat(turnText)) {
      const [tracked, saved] = await Promise.all([
        o.platform.transactions.listTracked(SEPOLIA, ctx.from).catch(() => []),
        contacts ? contacts.list().catch(() => []) : Promise.resolve([]),
      ]);
      const repeat = resolveRepeat(
        turnText,
        toPayments(tracked),
        saved.filter((c) => c.chainId === SEPOLIA).map((c) => ({ name: c.name, address: c.address })),
      );
      if (repeat) {
        agentText = repeat.text;
        safetyNotes.push(repeat.note);
        pushPre({ label: "App Repeat · same as last time", ms: 0, category: "memory", status: "ok", failed: false, summary: REPEAT_RULE, input: { chars: turnText.length }, output: { rewritten: true } });
      }
    }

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
          text: agentText,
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
      pushPost({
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
      pushPost({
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
    pushPost({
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
      const run = queue.then(async () => {
        reads = new TurnReads();
        try {
          return await turn(message, opts?.signal);
        } finally {
          reads = null;
        }
      });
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
      pendingTokens.clear();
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
    async confirmToken(id) {
      const p = pendingTokens.take(id);
      if (!p || !o.platform.followedTokens) return { ok: false, line: tokenLines.expired };
      return confirmTokenCard(p.card, o.platform.followedTokens);
    },
    dismissToken: (id) => pendingTokens.drop(id),
    warm: () => agent.warm(),
    async prepare() {
      // The word lists are plain file reads; the models load through the agent (one ONNX session at a time).
      const [report] = await Promise.all([agent.prepare(), englishOnce(), glueWordsOnce()]);
      return report;
    },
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
