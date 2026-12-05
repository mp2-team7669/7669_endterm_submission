/**
 * The harness pipeline as an agent (docs/tasks/harness-pipeline.md WP2): what the worker hosts.
 * A new entry point next to createAgent(), which stays as it is.
 */
import type { DocumentLifecycle } from "./turnV2";
import type { ContactCandidate } from "../../contacts/fromChat";
import type { ContactSignal } from "../prefs/classify";
import type { Platform } from "../../platform/types";
import { HarnessMessage, HarnessResponse, type LlmStatus, type LlmTransport, type TokenRequest } from "../../schemas/harness";
import type { AssetSource } from "../intent/assets";
import { DEFAULT_CONFIG, pipelineOptions, switchModes } from "../../security/switches";
import { cleanMessage } from "../../tools/registry";
import { logger } from "../../utils/logger";
import { responses } from "./responses";
import { platformTransport } from "./transport";
import { PawsHarnessV2, type TurnTraceStep } from "./turnV2";
import { checkWholeMessage, type GateCheck } from "./appGate";
import { hasDeterministicInjection } from "./injection";
import { parseTokenRequest } from "../prefs/tokens";

/** What `prepare()` loaded: the classifier and tagger are required; the encoder is reported, not required. */
export interface PrepareReport {
  /** The classifier and the tagger are loaded. False: nothing is kept, and the next message loads them again. */
  ok: boolean;
  /** Monotonic ms the warm-up took (about 0 when everything was already loaded). */
  ms: number;
  /** The encoder session exists (some tagger-only paths still use it; the phone build ships without it). */
  encoder: boolean;
  /** Why something failed, without any message text. */
  error?: string;
}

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
 * A followed-token request (prefs/tokens.ts) that passed the whole-message checks the app runs before its own token
 * step (appGate.ts: secret scrub, meta request, Prompt Guard), plus the turn's deterministic injection check.
 * Anything else, or anything those checks stop, is null and goes to the turn as before (which blocks it there).
 */
async function tokenRoute(platform: Platform, text: string): Promise<{ request: TokenRequest; gate: Extract<GateCheck, { ok: true }> } | null> {
  const request = parseTokenRequest(text);
  if (!request || hasDeterministicInjection(text)) return null;
  const gate = await checkWholeMessage(platform, text);
  return gate.ok ? { request, gate } : null;
}

/** The reply for a routed token request: the terminal reads storage and asks y/N for a change; no model ran. */
function tokenResponse(sessionId: string, messageId: string, r: { request: TokenRequest; gate: Extract<GateCheck, { ok: true }> }, ms: number): HarnessResponse {
  return HarnessResponse.parse({
    kind: "token",
    sessionId,
    messageId,
    text: responses.tokenRoute,
    request: r.request,
    warnings: [],
    audit: {
      step: "route",
      rule: `tokens.${r.request.kind}`,
      intent: null,
      stages: r.gate.stages,
      skippedChecks: [...new Set(r.gate.skipped)],
      llm: null,
      config: { switches: switchModes(r.gate.cfg), pipeline: pipelineOptions(r.gate.cfg) },
      timingsMs: { total: Math.max(0, ms) },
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
  onTraceStep?: (step: TurnTraceStep) => void;
  /** Payment links from chat (paymentLinks.ts; reply kind "payment_link"). Unset: the turn is unchanged. */
  paymentLinks?: boolean;
  /** Gifts from chat (gifts.ts; reply kind "gift"). Unset: the turn is unchanged. */
  gifts?: boolean;
  /**
   * Followed-token requests from chat (prefs/tokens.ts; reply kind "token"), read before the turn as the app does
   * (app.ts), with or without an account. Unset: every message goes to the turn exactly as before.
   */
  tokens?: boolean;
}): PipelineAgent & {
  reset(sessionId: string): void;
  lastIntent(): { result: unknown; ms: number } | null;
  lastTrace(): TurnTraceStep[];
  takeContactCandidates(): ContactCandidate[];
  documents(): Promise<DocumentLifecycle>;
  prepare(): Promise<PrepareReport>;
} {
  const remote = opts.platform.llmRemote;
  const transport: LlmTransport =
    opts.transport ??
    (remote
      ? platformTransport(remote)
      : { complete: async () => ({ ok: false, error: { kind: "unavailable", retryable: false, message: "the assistant isn't configured" }, latencyMs: 0 }) });
  let harness: Promise<PawsHarnessV2> | null = null;
  /** True once a load has finished: a message that waits for the first load reports it (timingsMs.modelLoad). */
  let loaded = false;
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
      ...(opts.gifts ? { gifts: true } : {}),
    }).then(
      (h) => {
        loaded = true;
        return h;
      },
      (e: unknown) => {
        harness = null;
        throw e;
      },
    ));
  return {
    async handleMessage(message: unknown, msgOpts?: { signal?: AbortSignal }) {
      const m = HarnessMessage.safeParse(message);
      const sessionId = m.success ? m.data.sessionId : "invalid";
      const messageId = (m.success ? m.data.messageId : undefined) ?? globalThis.crypto.randomUUID();
      // Followed tokens need no account, so they are read before the account check (never with an attachment).
      if (opts.tokens && m.success && !m.data.document) {
        const t0 = Date.now();
        const routed = await tokenRoute(opts.platform, m.data.text);
        if (routed) return tokenResponse(sessionId, messageId, routed, Date.now() - t0);
      }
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
        const cold = !loaded;
        const tLoad = performance.now();
        const h = await (signal ? raceAbort(load(), signal) : load());
        const modelLoad = Math.round(performance.now() - tLoad);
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
            opts.onTraceStep?.(step);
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
        // A cold turn (it waited for the models to load) says how long; warm turns carry no modelLoad.
        if (!cold) return out.response;
        const audit = out.response.audit;
        return { ...out.response, audit: { ...audit, timingsMs: { ...audit.timingsMs, modelLoad } } };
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
    /**
     * Loads the local models once, before the first message: the classifier and tagger (the same load a message
     * would start, so concurrent callers share it), then the encoder. Never throws; a failure keeps nothing.
     */
    async prepare(): Promise<PrepareReport> {
      const t0 = performance.now();
      const ms = () => Math.round(performance.now() - t0);
      let h: PawsHarnessV2;
      try {
        h = await load();
      } catch (e) {
        return { ok: false, ms: ms(), encoder: false, error: e instanceof Error ? cleanMessage(e.message) : "unknown" };
      }
      try {
        await h.warmEncoder();
        return { ok: true, ms: ms(), encoder: true };
      } catch (e) {
        return { ok: true, ms: ms(), encoder: false, error: e instanceof Error ? cleanMessage(e.message) : "unknown" };
      }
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
