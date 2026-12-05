/**
 * The agent worker. It hosts the harness pipeline (createAppAgentV2 → createPipelineAgentV2) with:
 *   - the main thread's Tauri Platform as a Comlink proxy (invoke() only works on the main thread),
 *   - the preference worker's port (lib/prefClient.ts), for the preference extractor.
 * It never signs or broadcasts: the review card's "Sign and send" runs features/actions on the main thread.
 *
 * USE_PIPELINE = false goes back to the old createAgent() (echo without a model) in one line.
 */
import * as Comlink from "comlink";
import { createAgent, type Agent, type Platform } from "@paws/core";
import { createAppAgentV2, type AppAgent, type AppMessage, type AppPrefEvent, type AppTurn } from "@paws/core/pipeline/harness/app";
import { configureIntent, urlAssetSource } from "@paws/core/pipeline/intent";
import { portExtractor } from "@/lib/prefClient";
import { createTrace, finishDetailedTrace, finishPausedDetailedTrace, finishPausedTrace, finishTrace, toDevTraceStack, withStages, type DevTraceEntry, type StageListener } from "./devStages";
type TurnTraceStep = Parameters<typeof finishDetailedTrace>[0][number];
import { DEV_STEPS } from "@/lib/devSteps";

const USE_PIPELINE = true;

const ASSETS = "/agent-assets";

let app: AppAgent | null = null;
/** DEV ONLY: the chat's listener for the current pipeline step (devStages.ts). TODO(frontend): remove. */
let stageListener: StageListener | null = null;
let traceListener: ((entries: DevTraceEntry[]) => void) | null = null;
let currentStage: string | null = null;
let activeAbort: AbortController | null = null;
let liveDetailedSteps: TurnTraceStep[] = [];
const emitStage = (stage: string | null) => {
  currentStage = stage;
  void Promise.resolve(stageListener?.(stage)).catch(() => {});
};
const emitLiveTrace = (entries: DevTraceEntry[]) => {
  void Promise.resolve(traceListener?.(entries)).catch(() => {});
};
/** DEV ONLY: the current turn's calls, for the steps rows above each reply. TODO(frontend): remove. */
const trace = createTrace();

/** A turn as the chat gets it. `devTrace` only in dev builds (devStages.ts). TODO(frontend): remove it. */
export type WorkerTurn = AppTurn & { devTrace?: DevTraceEntry[] };

let legacy: Agent | null = null;

function need(): AppAgent {
  if (!app) throw new Error(legacy ? "The old agent is in use (USE_PIPELINE = false)" : "Agent not initialised");
  return app;
}

const api = {
  async init(platform: Platform, prefPort: MessagePort) {
    if (!USE_PIPELINE) {
      legacy = await createAgent({ platform, assetBase: ASSETS });
      return;
    }
    // One source for the pipeline and the v1 classifier: the model is cached per source object, so two
    // would load the encoder twice (audit F11). Without configureIntent, a classifyIntent() call in this
    // worker would fall back to the Node file loader.
    const assets = urlAssetSource(ASSETS);
    configureIntent(assets, { wasmPaths: "/ort/" });
    const extractor = portExtractor(prefPort);
    app = createAppAgentV2({
      // DEV ONLY: report each step for the line under the thinking dots. TODO(frontend): remove.
      platform: DEV_STEPS ? withStages(platform, emitStage, trace.record) : platform,
      assets,
      extractor,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      wasmPaths: "/ort/",
      taggerOnly: true,
      paymentLinks: true,
      onStage: (s: string) => emitStage(s),
      onTraceStep: (step: TurnTraceStep) => {
        if (!DEV_STEPS) return;
        liveDetailedSteps.push(step);
        emitLiveTrace(toDevTraceStack(liveDetailedSteps));
      },
    });
    // Load the preference model now, so the first reply isn't kept waiting for it. Fixed text only.
    void extractor.analyze("hello").catch(() => {});
    // The same for the intent model, tagger, encoder and word lists. Not `ok`: nothing is kept, the first message loads them.
    void app.prepare();
  },
  async handleMessage(message: AppMessage): Promise<WorkerTurn | null> {
    activeAbort?.abort();
    const ac = new AbortController();
    activeAbort = ac;
    emitStage("Reading your message");
    liveDetailedSteps = [];
    emitLiveTrace([]);
    trace.take(); // DEV ONLY: start this turn's trace empty
    try {
      const turn = await need().handleMessage(message, { signal: ac.signal });
      if (ac.signal.aborted) return null;
      if (!DEV_STEPS) return turn;
      // DEV ONLY (TODO(frontend): remove): the steps rows above the reply.
      const calls = trace.take();
      const detailed = need().lastTrace?.() ?? [];
      if (detailed.length > 0) {
        return { ...turn, devTrace: finishDetailedTrace(detailed, turn.response.audit) };
      }
      // Fallback when the detailed trace is unavailable.
      return { ...turn, devTrace: finishTrace(calls, need().lastIntent?.() ?? null, turn.response.audit, "Tagger & masked text (v2)") };
    } catch (e) {
      if (ac.signal.aborted || (e instanceof Error && e.name === "AbortError")) return null;
      throw e;
    } finally {
      if (activeAbort === ac) activeAbort = null;
      emitStage(null);
    }
  },
  cancel(): DevTraceEntry[] {
    const stageAtPause = currentStage;
    activeAbort?.abort();
    activeAbort = null;
    emitStage(null);
    if (!DEV_STEPS) return [];
    const calls = trace.take();
    const detailed = need().lastTrace?.() ?? [];
    if (detailed.length > 0) {
      return finishPausedDetailedTrace(detailed, stageAtPause);
    }
    return finishPausedTrace(calls, stageAtPause);
  },
  /** DEV ONLY: the current pipeline step, for the line under the thinking dots. TODO(frontend): remove. */
  onStage(cb: StageListener) {
    stageListener = cb;
  },
  /** DEV ONLY: live trace steps emitted as each pipeline step finishes. TODO(frontend): remove. */
  onTrace(cb: (entries: DevTraceEntry[]) => void) {
    traceListener = cb;
  },
  sessionId(): string {
    return need().sessionId();
  },
  newChat(): string {
    return need().newChat();
  },
  onPreferenceEvent(cb: (e: AppPrefEvent) => void) {
    need().onPreferenceEvent((e) => void Promise.resolve(cb(e)).catch(() => {}));
  },
  confirmPreference: (id: string) => need().confirmPreference(id),
  dismissPreference: (id: string) => need().dismissPreference(id),
  undoPreference: () => need().undoPreference(),
  // Goal contact-approval: the contact card's Save (with an edited name) and Don't save
  confirmContact: (id: string, name?: string) => need().confirmContact(id, name),
  dismissContact: (id: string) => need().dismissContact(id),
  // A safety warning made less strict from chat: the card's Confirm and Cancel
  confirmSafety: (id: string, choice?: number) => need().confirmSafety(id, choice),
  dismissSafety: (id: string) => need().dismissSafety(id),
  // A price alert from chat (goal 261130-price-alerts): the card's Confirm and Cancel
  confirmAlert: async (id: string) => need().confirmAlert?.(id) ?? { ok: false, line: "Price alerts aren't available here." },
  dismissAlert: (id: string) => need().dismissAlert?.(id) ?? false,
  // A followed/unlisted token-list change from chat: the card's Confirm and Cancel
  confirmToken: async (id: string) => need().confirmToken?.(id) ?? { ok: false, line: "Token watchlist isn't available here." },
  dismissToken: (id: string) => need().dismissToken?.(id) ?? false,
  // Attached invoices (spec document-attachments §9.5): the chat reports a payment's broadcast and outcome.
  markDocumentBroadcast: async (sessionId: string, docId: string, txHash: string) => need().markDocumentBroadcast?.(sessionId, docId, txHash),
  markDocumentOutcome: async (sessionId: string, docId: string, outcome: "confirmed" | "dropped" | "failed" | "unknown") =>
    need().markDocumentOutcome?.(sessionId, docId, outcome),
  dismissDocument: async (sessionId: string, docId: string) => need().dismissDocument?.(sessionId, docId),
};

export type AgentApi = typeof api;
Comlink.expose(api);
