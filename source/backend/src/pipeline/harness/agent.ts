/**
 * The harness pipeline as an agent (docs/tasks/harness-pipeline.md WP2): what the worker hosts.
 * A new entry point next to createAgent(), which stays as it is.
 *
 * In the worker: configureIntent(urlAssetSource("/agent-assets"), { wasmPaths: "/ort/" }) first, then
 * createPipelineAgent({ platform, assets: urlAssetSource("/agent-assets") }). In Node: nodeAssetSource().
 */
import type { DocumentLifecycle } from "./turnV2";
import type { ContactCandidate } from "../../contacts/fromChat";
import type { ContactSignal } from "../prefs/classify";
import { MemoryContacts, type Contacts } from "../../contacts/types";
import type { Platform } from "../../platform/types";
import { HarnessMessage, HarnessResponse, type ContextProvider, type Issue, type LlmStatus, type LlmTransport } from "../../schemas/harness";
import type { IntentResult } from "../../schemas/intent";
import { classifyIntent, type AssetSource } from "../intent";
import { loadPromptLibrary } from "./buildPrompt";
import { NullContextProvider } from "./context";
import { NullPreferences, type PreferenceSource } from "./preferences";
import { SessionStore } from "./session";
import { DEFAULT_CONFIG, pipelineOptions, switchModes } from "../../security/switches";
import { cleanMessage } from "../../tools/registry";
import { logger } from "../../utils/logger";
import { responses } from "./responses";
import { platformTransport } from "./transport";
import { runHarnessTurn, type SafetyWarningInput } from "./turn";
import { PawsHarnessV2, type TurnTraceStep } from "./turnV2";

export interface PipelineAgent {
  /** One message: `{ sessionId, messageId?, text, ctx? }`. Never throws unless aborted via signal. */
  handleMessage(message: unknown, opts?: { signal?: AbortSignal }): Promise<HarnessResponse>;
  /** Bootstraps Tor and checks the models' attestation in the sidecar. Sends no prompt. */
  warm(): Promise<LlmStatus | null>;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("Turn aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Turn aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export interface PipelineAgentOptions {
  platform: Platform;
  /** Where the prompts (assets/prompts) and the intent model are read from. */
  assets: AssetSource;
  /** DECISION(contacts-source): an empty in-memory address book until the encrypted store lands. */
  contacts?: Contacts;
  /** PLACEHOLDER(context-extractor): NullContextProvider by default. */
  context?: ContextProvider;
  /** PLACEHOLDER(preferences-source): NullPreferences by default. */
  preferences?: PreferenceSource;
  /** IANA time zone of the user, for schedules. */
  timezone?: string;
  /** For tests: replaces Platform.llmRemote. */
  transport?: LlmTransport;
  sessions?: SessionStore;
  /** For tests: the LLM loop's backoff sleep. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Step 3. Replaces classifyIntent (the app adds session-memory resolution after it:
   * pipeline/harness/memory/resolve.ts). Unset: classifyIntent, exactly as before.
   */
  classify?: (text: string) => Promise<IntentResult>;
  /**
   * Step 6: the "earlier in this chat" summary (memory/summary.ts), built by code from fixed phrases
   * and refs. Unset, or returning null/"": the prompt is exactly as before.
   */
  sessionSummary?: (sessionId: string) => Promise<string | null>;
  /**
   * Step 5: soft warnings from the user's stricter-only safety settings (pipeline/harness/appSafety.ts),
   * added after the prechecks. Unset: no extra warnings, exactly as before.
   */
  safetyWarnings?: (input: SafetyWarningInput) => Promise<Issue[]>;
  /**
   * Steps 1 and 5: the app's background preference job (prefs/background.ts). Awaited before the saved
   * default account and before the prechecks, so "warn me above 0.005 ETH and send …" and "save
   * Rahul as 0x… and send him …" see this message's own changes. Unset: nothing awaited, as before.
   */
  awaitGlobalWrites?: () => Promise<void>;
}

export function createPipelineAgent(opts: PipelineAgentOptions): PipelineAgent {
  const sessions = opts.sessions ?? new SessionStore();
  const deps = {
    platform: opts.platform,
    classify: opts.classify ?? ((text: string) => classifyIntent(text, { assets: opts.assets })),
    sessions,
    contacts: opts.contacts ?? new MemoryContacts(),
    context: opts.context ?? new NullContextProvider(),
    preferences: opts.preferences ?? new NullPreferences(),
    prompts: () => loadPromptLibrary(opts.assets),
    ...(opts.transport ? { transport: opts.transport } : {}),
    ...(opts.timezone ? { timezone: opts.timezone } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.sessionSummary ? { sessionSummary: opts.sessionSummary } : {}),
    ...(opts.safetyWarnings ? { safetyWarnings: opts.safetyWarnings } : {}),
    ...(opts.awaitGlobalWrites ? { awaitGlobalWrites: opts.awaitGlobalWrites } : {}),
  };
  return {
    handleMessage: (message) => runHarnessTurn(deps, message),
    async warm() {
      return opts.platform.llmRemote ? opts.platform.llmRemote.warm().catch(() => null) : null;
    },
  };
}

/** The fixed "pick an account" reply when a v2 turn has no wallet and account to work on. */
export function chooseAccountResponse(sessionId: string, messageId: string): HarnessResponse {
  return HarnessResponse.parse({
    kind: "clarify",
    sessionId,
    messageId,
    text: responses.chooseAccount,
    warnings: [],
    missing: [],
    options: [],
    audit: {
      step: "8_draft",
      rule: "draft.no_account",
      intent: null,
      stages: [],
      skippedChecks: [],
      llm: null,
      config: { switches: switchModes(DEFAULT_CONFIG), pipeline: pipelineOptions(DEFAULT_CONFIG) },
      timingsMs: { total: 0 },
    },
  });
}

/**
 * The trial pipeline (harness_v2) behind the same PipelineAgent interface:
 * used by the app (createAppAgentV2) and `pnpm harness`. Real data through Platform (realData.ts),
 * NEAR over Tor through the sidecar (platformTransport) unless `transport` is given.
 * Never throws: any internal error becomes a valid HarnessResponse (`kind: "error", code: "internal"`).
 */
export function createPipelineAgentV2(opts: {
  platform: Platform;
  assets: AssetSource;
  transport?: LlmTransport;
  wasmPaths?: string;
  timezone?: string;
  contactSignal?: (text: string) => Promise<ContactSignal | null>;
  sessionSaved?: (sessionId: string) => number;
  taggerOnly?: boolean;
  onStage?: (stage: string) => void;
  /** Payment links from chat (paymentLinks.ts; reply kind "payment_link"). Unset: the turn is unchanged. */
  paymentLinks?: boolean;
}): PipelineAgent & {
  reset(sessionId: string): void;
  lastIntent(): { result: unknown; ms: number } | null;
  lastTrace(): TurnTraceStep[];
  takeContactCandidates(): ContactCandidate[];
  documents(): Promise<DocumentLifecycle>;
} {
  const remote = opts.platform.llmRemote;
  const transport: LlmTransport =
    opts.transport ??
    (remote
      ? platformTransport(remote)
      : { complete: async () => ({ ok: false, error: { kind: "unavailable", retryable: false, message: "the assistant isn't configured" }, latencyMs: 0 }) });
  let harness: Promise<PawsHarnessV2> | null = null;
  /** Contacts from the last turn, waiting to become approval cards; nothing is saved until Save. */
  let contactCandidates: ContactCandidate[] = [];
  let lastIntentSnapshot: { result: unknown; ms: number } | null = null;
  let lastTraceSteps: TurnTraceStep[] = [];
  const load = () =>
    (harness ??= PawsHarnessV2.create(opts.assets, {
      zeroLlmReads: true,
      taggerOnly: opts.taggerOnly ?? opts.transport === undefined,
      ...(opts.wasmPaths ? { wasmPaths: opts.wasmPaths } : {}),
      ...(opts.contactSignal ? { contactSignal: opts.contactSignal } : {}),
      ...(opts.sessionSaved ? { sessionSaved: opts.sessionSaved } : {}),
      ...(opts.paymentLinks ? { paymentLinks: true } : {}),
    }).catch((e) => {
      harness = null;
      throw e;
    }));
  return {
    async handleMessage(message: unknown, msgOpts?: { signal?: AbortSignal }) {
      const m = HarnessMessage.safeParse(message);
      const sessionId = m.success ? m.data.sessionId : "invalid";
      const messageId = (m.success ? m.data.messageId : undefined) ?? globalThis.crypto.randomUUID();
      if (!m.success || !m.data.ctx) return chooseAccountResponse(sessionId, messageId);
      lastIntentSnapshot = null;
      lastTraceSteps = [];
      contactCandidates = [];
      const signal = msgOpts?.signal;
      const turnTransport: LlmTransport = signal
        ? {
            complete: (req) => raceAbort(transport.complete(req), signal),
          }
        : transport;
      try {
        const h = await (signal ? raceAbort(load(), signal) : load());
        if (signal?.aborted) throw new DOMException("Turn aborted", "AbortError");
        const useTaggerOnly = opts.taggerOnly ?? opts.transport === undefined;
        const out = await h.handleTurn(opts.platform, turnTransport, {
          sessionId: m.data.sessionId,
          messageId,
          text: m.data.text,
          ctx: m.data.ctx,
          ...(m.data.localModel ? { localModel: m.data.localModel } : {}),
          ...(m.data.document ? { document: m.data.document } : {}),
          ...(opts.timezone ? { timezone: opts.timezone } : {}),
          ...(opts.onStage ? { onStage: opts.onStage } : {}),
          ...(signal ? { signal } : {}),
          onTraceStep: (step) => {
            lastTraceSteps.push(step);
          },
        });
        lastTraceSteps = out.trace ?? lastTraceSteps;
        lastIntentSnapshot = {
          result: useTaggerOnly
            ? {
                mode: "tagger_only",
                maskedText: out.diagnostics.maskedPromptPreview,
                entities: out.intentResult.tagger.entities,
                tokensOrdered: out.intentResult.tokensOrdered,
              }
            : out.intentResult,
          ms: out.response.audit.timingsMs.intent ?? 0,
        };
        contactCandidates = h.data.takeCandidates();
        return out.response;
      } catch (e) {
        if (signal?.aborted || (e instanceof Error && e.name === "AbortError")) {
          throw e;
        }
        const msg = e instanceof Error ? `${e.name}: ${cleanMessage(e.message)}` : "unknown";
        logger.error("v2 harness turn failed", { error: msg });
        return HarnessResponse.parse({
          kind: "error",
          code: "internal",
          sessionId,
          messageId,
          text: responses.internal,
          warnings: [],
          audit: {
            step: "1_receive",
            rule: "internal.error",
            intent: null,
            stages: [],
            skippedChecks: [`Internal error: ${msg}`],
            llm: null,
            config: { switches: switchModes(DEFAULT_CONFIG), pipeline: pipelineOptions(DEFAULT_CONFIG) },
            timingsMs: { total: 0 },
          },
        });
      }
    },
    async warm() {
      return remote ? remote.warm().catch(() => null) : null;
    },
    /** The harness's document lifecycle (spec document-attachments §5), for the app's watchTx outcomes. */
    documents: async () => (await load()).documentLifecycle(),
    reset(sessionId: string) {
      lastIntentSnapshot = null;
      lastTraceSteps = [];
      contactCandidates = [];
      void harness?.then((h) => h.resetSession(sessionId)).catch(() => {});
      void remote?.clearContext?.().catch(() => {});
    },
    lastIntent() {
      return lastIntentSnapshot;
    },
    lastTrace() {
      return lastTraceSteps;
    },
    /** The contacts the last turn wants saved: each becomes an approval card (goal contact-approval). */
    takeContactCandidates() {
      const out = contactCandidates;
      contactCandidates = [];
      return out;
    },
  };
}
