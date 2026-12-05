/**
 * The sidecar's LLM service: one warm Tor client, one NEAR client, and one local LLM client for the life of the process.
 * Used by the bridge methods `llm.complete`, `llm.warm`, and `models.*` (server/bridge.ts). Node only.
 *
 * Tor starts on the first `llm.warm` (the app calls it at startup) or the first `llm.complete`, not
 * when the sidecar starts: the sidecar also serves wallets, sends and tests that must not open Tor
 * connections. It is closed when the process exits.
 */
import type { TcbStatus } from "@phala/dcap-qvl";
import { LlmRequestWire, type LlmErrorKind, type LlmResponse, type LlmStatus } from "../schemas/harness";
import { NearClient } from "./near";
import { LocalLlamaClient } from "./local";
import type { LocalModelInfo } from "./localCatalog";
import { OpenRouterClient } from "./openrouter";
import type { AttestationPins } from "./pinSchema";
import { createTorFetcher, type TorFetcher } from "./tor";
import { logger } from "../utils/logger";
import type { WebSearchStatus } from "../web/search";

const OPENROUTER_FALLBACK_KINDS: ReadonlySet<LlmErrorKind> = new Set([
  "network",
  "timeout",
  "unavailable",
  "rate_limited",
  "attestation",
  "auth",
]);

export interface LlmServiceOptions {
  /** NEARAI_API_KEY, read on each call (from the environment or .env.local). Never logged or returned. */
  apiKey: () => string | undefined;
  /** Optional OPENROUTER_API_KEY fallback when NEAR AI is down or unavailable. */
  openRouterApiKey?: () => string | undefined;
  /** Models to attest on warm-up (pipeline.models main and fallback). */
  models: () => string[];
  /** attestation.acceptedTcb from paws.security.json. */
  acceptedTcb?: () => readonly TcbStatus[] | undefined;
  /** attestation.pins from paws.security.json. */
  pins?: () => AttestationPins | undefined;
  /** Web search's state, reported with the LLM's (the sidecar's web.search). */
  webSearch?: () => WebSearchStatus;
  tor?: TorFetcher;
  near?: NearClient;
  modelsDir?: string;
  localClient?: LocalLlamaClient;
  openrouter?: OpenRouterClient;
  /** Called right before falling back to OpenRouter when NEAR AI is unreachable/unavailable. */
  onFallback?: (info: { kind: LlmErrorKind; reason: string }) => void;
}

export class LlmService {
  private readonly tor: TorFetcher;
  private readonly near: NearClient;
  private readonly local: LocalLlamaClient;
  private activeLocalModel: string | null = null;
  private readonly modelsDir?: string;
  private readonly openrouter: OpenRouterClient;
  private lastFallback: LlmStatus["fallback"];

  constructor(private readonly opts: LlmServiceOptions) {
    this.tor = opts.tor ?? createTorFetcher();
    this.near = opts.near ?? new NearClient({ tor: this.tor, apiKey: opts.apiKey, acceptedTcb: opts.acceptedTcb, pins: opts.pins });
    this.modelsDir = opts.modelsDir;
    this.local = opts.localClient ?? new LocalLlamaClient({ modelsDir: opts.modelsDir });
    this.openrouter =
      opts.openrouter ??
      new OpenRouterClient({
        tor: this.tor,
        apiKey: () => opts.openRouterApiKey?.(),
        model: () => process.env.PAWS_OPENROUTER_MODEL,
      });
  }

  /** One LLM call. Falls back to OpenRouter over Tor when NEAR AI fails and an OpenRouter key is configured. */
  async complete(params: unknown): Promise<LlmResponse> {
    const req = LlmRequestWire.safeParse(params);
    if (!req.success) return { ok: false, error: { kind: "bad_request", retryable: false, message: "invalid llm.complete request" }, latencyMs: 0 };

    const targetLocalModel = (req.data.localModel && req.data.localModel.trim()) || this.activeLocalModel;
    if (targetLocalModel) {
      try {
        return await this.local.complete(req.data, targetLocalModel, this.modelsDir);
      } catch (e) {
        return { ok: false, error: { kind: "unavailable", retryable: false, message: `Local LLM call failed (${e instanceof Error ? e.name : "error"})` }, latencyMs: 0 };
      }
    }

    const hasOpenRouterKey = Boolean(this.opts.openRouterApiKey?.()?.trim());
    const provider = req.data.provider ?? "near";
    if (provider !== "near") {
      // Chosen by the user (or confirmed after NEAR AI failed): never goes to NEAR AI.
      if (!hasOpenRouterKey) return { ok: false, error: { kind: "auth", retryable: false, message: "No OpenRouter key is set. Add one in Settings, AI fallback." }, latencyMs: 0 };
      if (provider === "openrouter_fallback") {
        this.lastFallback = { at: Date.now(), kind: "unavailable", reason: "NEAR AI could not be used; you chose to use OpenRouter." };
        this.opts.onFallback?.({ kind: "unavailable", reason: this.lastFallback.reason });
      }
      return this.openrouter.complete(req.data);
    }

    try {
      const res = await this.near.complete(req.data);
      if (!res.ok && OPENROUTER_FALLBACK_KINDS.has(res.error.kind) && hasOpenRouterKey && req.data.askBeforeFallback) {
        // The caller asks the user first, then sends the same request again with provider "openrouter_fallback".
        return { ...res, error: { ...res.error, fallbackAvailable: true } };
      }
      if (!res.ok && OPENROUTER_FALLBACK_KINDS.has(res.error.kind) && hasOpenRouterKey) {
        // Visible, never silent: a pin mismatch or a fake NEAR must not turn into unnoticed unattested traffic.
        this.lastFallback = { at: Date.now(), kind: res.error.kind, reason: res.error.message };
        this.opts.onFallback?.({ kind: res.error.kind, reason: res.error.message });
        logger.warn(`[llm] ${req.data.model}: NEAR AI ${res.error.kind} (${res.error.message}); answered by OpenRouter, not attested`);
        return await this.openrouter.complete(req.data);
      }
      return res;
    } catch (e) {
      // NearClient does not throw; this is a bug guard. No request text in the message.
      return { ok: false, error: { kind: "network", retryable: true, message: `LLM call failed (${e instanceof Error ? e.name : "error"})` }, latencyMs: 0 };
    }
  }

  /** Bootstraps Tor and checks the attestation of the configured models. Sends no prompt and spends no credits. */
  async warm(): Promise<LlmStatus> {
    let tor: LlmStatus["tor"] = "ready";
    try {
      await this.tor.ready();
    } catch {
      tor = "failed";
    }
    // TODO(security): retry a TRANSIENT attestation result here when the NEAR report itself could not be fetched
    // (Intel's collateral fetch already retries once on a fresh circuit, dcap.ts). Status then shows "ATTESTATION
    // FAILED" although nothing failed to verify. Chat is unaffected (the LLM loop retries transient errors).
    if (tor === "ready") for (const m of this.opts.models()) await this.near.attestation(m);
    return this.status(tor);
  }

  status(tor: LlmStatus["tor"] = this.tor.state() === "ready" ? "ready" : this.tor.state() === "failed" ? "failed" : "starting"): LlmStatus {
    return {
      tor,
      keyConfigured: Boolean(this.opts.apiKey()?.trim()),
      openRouterKeyConfigured: Boolean(this.opts.openRouterApiKey?.()?.trim()),
      ...(this.lastFallback ? { fallback: this.lastFallback } : {}),
      attested: this.near.attestationStatus(),
      ...(this.opts.webSearch ? { webSearch: this.opts.webSearch() } : {}),
      ...(this.activeLocalModel ? { activeLocalModel: this.activeLocalModel } : {}),
    };
  }

  /** List local model specifications and their download status. */
  async listLocalModels(): Promise<LocalModelInfo[]> {
    return this.local.list(this.modelsDir);
  }

  /** Download a local model by id with progress reporting. */
  async downloadLocalModel(
    id: string,
    onProgress?: (info: import("./local").ModelDownloadProgress) => void,
  ): Promise<{ ok: boolean; id: string; filePath?: string; cancelled?: boolean }> {
    return this.local.download(id, this.modelsDir, onProgress);
  }

  /** Cancel an active local model download. */
  async cancelLocalModelDownload(id: string): Promise<{ ok: true }> {
    return this.local.cancelDownload(id);
  }

  /** Return actual computer hardware specs for the local models dialog. */
  async getSystemSpecs(): Promise<import("./local").SystemSpecs> {
    return this.local.systemSpecs();
  }

  /** Select active local model for inference or null to revert to cloud mode. */
  async selectLocalModel(id: string | null): Promise<{ ok: boolean; activeLocalModel: string | null }> {
    this.activeLocalModel = id ? id.trim() : null;
    if (!this.activeLocalModel) {
      await this.local.unload();
    }
    return { ok: true, activeLocalModel: this.activeLocalModel };
  }

  /** Dispose local llama.cpp context (KV cache) on session wipe so no session tokens remain in memory. */
  async clearLocalContext(): Promise<{ ok: true }> {
    await this.local.clearContext();
    return { ok: true };
  }

  /** Delete a local model file and unload if active. */
  async deleteLocalModel(id: string): Promise<{ ok: boolean }> {
    if (this.activeLocalModel === id) {
      this.activeLocalModel = null;
    }
    return this.local.remove(id, this.modelsDir);
  }

  getActiveLocalModel(): string | null {
    return this.activeLocalModel;
  }

  close(): void {
    this.tor.close();
    void this.local.unload();
  }
}

let service: LlmService | undefined;

/** The process-wide service, created on first use and closed on exit. */
export function llmService(opts: LlmServiceOptions): LlmService {
  if (!service) {
    const s = new LlmService(opts);
    service = s;
    // Only "exit": signal handling stays with the bridge (it locks wallets on the way out).
    process.once("exit", () => s.close());
  }
  return service;
}
