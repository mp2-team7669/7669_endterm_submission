/**
 * The sidecar's LLM service: one warm Tor client, the Routstr node route (routstr.ts, the default: NEAR AI through the
 * PAWS node), and one local LLM client for the life of the process. Used by the bridge methods `llm.complete`,
 * `llm.warm`, and `models.*` (server/bridge.ts). Node only.
 *
 * Fallback order (fallbackOrder.ts asks the user before each step; this service only says which steps are open):
 *   1. the Routstr node, paid with the zkAPI note (provider "near");
 *   2. the user's own NEAR AI key, straight to NEAR (nearKey.ts, provider "near_key"): attested and E2EE like the node
 *      route, but NEAR sees the user's account. Open when the node route fails for availability or payment and a key
 *      is set (`nearKeyAvailable`);
 *   3. the user's OpenRouter key over Tor, unattested (provider "openrouter_fallback"): open when a NEAR route fails
 *      for availability and a key is set (`fallbackAvailable`).
 * Never on "tampered" (evidence of an attack on the route): that error goes to the LLM loop as it is.
 *
 * Tor starts on the first `llm.warm` (the app calls it at startup) or the first `llm.complete`, not
 * when the sidecar starts: the sidecar also serves wallets, sends and tests that must not open Tor
 * connections. It is closed when the process exits.
 */
import { dirname } from "node:path";
import type { TcbStatus } from "@phala/dcap-qvl";
import { LlmRequestWire, type LlmErrorKind, type LlmResponse, type LlmStatus, type LlmVia } from "../schemas/harness";
import { NearAttestations } from "./near";
import { NearKeyClient } from "./nearKey";
import { RoutstrClient, ZkCredential, ZkFetch, type ConnectionEvent } from "./routstr";
import type { RecordEgress } from "./routstrGate";
import { createRoutstrTor, findTor } from "./routstrTor";
import { LocalLlamaClient } from "./local";
import type { LocalModelInfo } from "./localCatalog";
import { OpenRouterClient } from "./openrouter";
import type { AttestationPins } from "./pinSchema";
import { createTorFetcher, type TorFetcher } from "./tor";
import { logger } from "../utils/logger";
import type { WebSearchStatus } from "../web/search";

/** The failures a fallback may answer instead: availability, and payment (the note can't pay, a key has no credits).
 *  Never "tampered", "refused_unmasked" or "bad_request". */
const FALLBACK_KINDS: ReadonlySet<LlmErrorKind> = new Set(["network", "timeout", "unavailable", "rate_limited", "attestation", "auth", "quota"]);

export interface LlmServiceOptions {
  /** PAWS_ROUTSTR_URL / _PUBKEY, read on each call (from the environment or .env.local). */
  routstrConfig: () => { url?: string; pubkey?: string };
  /** backend/native/routstr (scripts/build-routstr.mjs). */
  routstrDir: string;
  /** The node route's streams, into the bridge's egress log. */
  record?: RecordEgress;
  /** The user's own NEAR AI key (NEARAI_API_KEY or Settings): the first fallback. Never logged or returned. */
  nearApiKey?: () => string | undefined;
  /** The user's OpenRouter key (OPENROUTER_API_KEY or Settings): the last fallback. */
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
  /** The OpenRouter fallback's own Tor route (its own circuit and egress entry); the main Tor client when unset. */
  openRouterTor?: TorFetcher;
  routstr?: Pick<RoutstrClient, "complete" | "warm" | "state">;
  modelsDir?: string;
  localClient?: LocalLlamaClient;
  openrouter?: Pick<OpenRouterClient, "complete">;
  nearKey?: Pick<NearKeyClient, "complete">;
  /** Called right before a fallback answers in the node route's place. */
  onFallback?: (info: { via: "near_key" | "openrouter"; kind: LlmErrorKind; reason: string }) => void;
  /** The node route's paid connection: opening, open, failed (routstr.ts). */
  onConnection?: (state: ConnectionEvent) => void;
  /** The node route's paid connection is due for renewal (routstr.ts renewDue). */
  onRenewDue?: () => void;
}

/** Tags a reply with the route that gave it (the node route tags its own, with its receipt's charge). */
function answeredBy(route: LlmVia["route"], res: LlmResponse): LlmResponse {
  return res.ok ? { ...res, via: { ...res.via, route } } : res;
}

export class LlmService {
  private readonly tor: TorFetcher;
  private readonly attestations: NearAttestations;
  private readonly routstr: Pick<RoutstrClient, "complete" | "warm" | "state">;
  private readonly local: LocalLlamaClient;
  private activeLocalModel: string | null = null;
  private readonly modelsDir?: string;
  private readonly openrouter: Pick<OpenRouterClient, "complete">;
  private readonly nearKey: Pick<NearKeyClient, "complete">;
  private lastFallback: LlmStatus["fallback"];

  constructor(private readonly opts: LlmServiceOptions) {
    this.tor = opts.tor ?? createTorFetcher();
    this.attestations = new NearAttestations({ tor: this.tor, acceptedTcb: opts.acceptedTcb, pins: opts.pins });
    this.routstr =
      opts.routstr ??
      new RoutstrClient({
        config: opts.routstrConfig,
        attestation: (m) => this.attestations.attestation(m),
        dropAttestation: (m) => this.attestations.drop(m),
        freshCircuit: () => this.tor.freshCircuit(),
        tor: createRoutstrTor({ torBin: findTor(dirname(opts.routstrDir)) }),
        driverDir: opts.routstrDir,
        ...(opts.record ? { record: opts.record } : {}),
        ...(opts.onConnection ? { onConnection: opts.onConnection } : {}),
        ...(opts.onRenewDue ? { onRenewDue: opts.onRenewDue } : {}),
      });
    this.modelsDir = opts.modelsDir;
    this.local = opts.localClient ?? new LocalLlamaClient({ modelsDir: opts.modelsDir });
    this.openrouter =
      opts.openrouter ??
      new OpenRouterClient({
        tor: opts.openRouterTor ?? this.tor,
        apiKey: () => opts.openRouterApiKey?.(),
        model: () => process.env.PAWS_OPENROUTER_MODEL,
      });
    this.nearKey = opts.nearKey ?? new NearKeyClient({ tor: this.tor, apiKey: () => opts.nearApiKey?.(), attestations: this.attestations });
  }

  /** The node route's zkAPI surface for Rust (internal.zkapi.*), or null when the route is a test fake. */
  zk(): Pick<RoutstrClient, "zkState" | "zkUse" | "zkFetch" | "zkClearance" | "zkRecorded" | "zkEnd" | "zkRenew" | "zkHold"> | null {
    return this.routstr instanceof RoutstrClient ? this.routstr : null;
  }

  /** One LLM call on the provider asked for; says which fallback is open when it fails (see the file comment). */
  async complete(params: unknown): Promise<LlmResponse> {
    const req = LlmRequestWire.safeParse(params);
    if (!req.success) return { ok: false, error: { kind: "bad_request", retryable: false, message: "invalid llm.complete request" }, latencyMs: 0 };

    const targetLocalModel = (req.data.localModel && req.data.localModel.trim()) || this.activeLocalModel;
    if (targetLocalModel) {
      try {
        return answeredBy("local", await this.local.complete(req.data, targetLocalModel, this.modelsDir));
      } catch (e) {
        return { ok: false, error: { kind: "unavailable", retryable: false, message: `Local LLM call failed (${e instanceof Error ? e.name : "error"})` }, latencyMs: 0 };
      }
    }

    const hasOpenRouterKey = Boolean(this.opts.openRouterApiKey?.()?.trim());
    const hasNearKey = Boolean(this.opts.nearApiKey?.()?.trim());
    const provider = req.data.provider ?? "near";
    if (provider === "openrouter" || provider === "openrouter_fallback") {
      // Chosen by the user (or confirmed after NEAR AI failed): never goes to NEAR AI.
      if (!hasOpenRouterKey) return { ok: false, error: { kind: "auth", retryable: false, message: "No OpenRouter key is set. Add one in Settings, AI fallback." }, latencyMs: 0 };
      if (provider === "openrouter_fallback") this.fellBack("openrouter", "unavailable", "NEAR AI could not be used; you chose to use OpenRouter.");
      return answeredBy("openrouter", await this.openrouter.complete(req.data));
    }

    try {
      // A network retry: the next attestation / collateral fetch over tor-js uses a new circuit (the route's own
      // connection takes a new circuit group whenever it reopens).
      if (req.data.freshCircuit) this.tor.freshCircuit();
      if (provider === "near_key" || provider === "near_key_fallback") {
        // Chosen by the user, or confirmed after the node route failed: never goes to the node.
        if (!hasNearKey) {
          const next = hasOpenRouterKey && req.data.askBeforeFallback ? { fallbackAvailable: true } : {};
          return { ok: false, error: { kind: "auth", retryable: false, message: "No NEAR AI key is set. Add one in Settings, AI fallback.", ...next }, latencyMs: 0 };
        }
        if (provider === "near_key_fallback") this.fellBack("near_key", "unavailable", "The PAWS node could not be used; you chose your own NEAR AI key.");
        const res = answeredBy("near_key", await this.nearKey.complete(req.data));
        if (!res.ok && FALLBACK_KINDS.has(res.error.kind) && hasOpenRouterKey && req.data.askBeforeFallback) {
          return { ...res, error: { ...res.error, fallbackAvailable: true } };
        }
        return res;
      }
      const res = await this.routstr.complete(req.data);
      if (!res.ok && req.data.askBeforeFallback) {
        // The caller asks the user first, then sends the same request again with the next provider.
        const nearKey = FALLBACK_KINDS.has(res.error.kind) && hasNearKey;
        const openRouter = FALLBACK_KINDS.has(res.error.kind) && hasOpenRouterKey;
        return nearKey || openRouter ? { ...res, error: { ...res.error, ...(nearKey ? { nearKeyAvailable: true } : {}), ...(openRouter ? { fallbackAvailable: true } : {}) } } : res;
      }
      if (!res.ok && FALLBACK_KINDS.has(res.error.kind) && hasOpenRouterKey) {
        // A caller that doesn't ask (scripts): visible, never silent; a fake NEAR or a node down must not turn into
        // unnoticed unattested traffic. The user's NEAR key is used only after a question.
        this.fellBack("openrouter", res.error.kind, res.error.message);
        logger.warn(`[llm] ${req.data.model}: the Routstr node ${res.error.kind} (${res.error.message}); answered by OpenRouter, not attested`);
        return answeredBy("openrouter", await this.openrouter.complete(req.data));
      }
      return res;
    } catch (e) {
      // RoutstrClient does not throw; this is a bug guard. No request text in the message.
      return { ok: false, error: { kind: "network", retryable: true, message: `LLM call failed (${e instanceof Error ? e.name : "error"})` }, latencyMs: 0 };
    }
  }

  private fellBack(via: "near_key" | "openrouter", kind: LlmErrorKind, reason: string): void {
    this.lastFallback = { at: Date.now(), via, kind, reason };
    this.opts.onFallback?.({ via, kind, reason });
  }

  /**
   * Bootstraps Tor, checks the attestation of the configured models, and opens the node route's connection in the
   * background (the offer fetch and the setup only). Sends no prompt.
   */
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
    if (tor === "ready") await Promise.all(this.opts.models().map((m) => this.attestations.attestation(m)));
    return this.prepare(tor);
  }

  /**
   * The user is typing (`llm.prepare`): open the node route's paid connection now. The route checks the main model's
   * attestation itself; the other models' checks are warm()'s, since each takes ~20 s over Tor when the cache is cold
   * (at most once an hour) and would come out of the time the setup has while the user types.
   */
  async prepare(tor?: LlmStatus["tor"], typing = false): Promise<LlmStatus> {
    if (tor === undefined) tor = await this.tor.ready().then(() => "ready" as const, () => "failed" as const);
    const main = this.opts.models()[0];
    if (tor === "ready" && main) this.routstr.warm(main, typing);
    return this.status(tor);
  }

  status(tor: LlmStatus["tor"] = this.tor.state() === "ready" ? "ready" : this.tor.state() === "failed" ? "failed" : "starting"): LlmStatus {
    return {
      tor,
      node: this.routstr.state(),
      openRouterKeyConfigured: Boolean(this.opts.openRouterApiKey?.()?.trim()),
      nearKeyConfigured: Boolean(this.opts.nearApiKey?.()?.trim()),
      ...(this.lastFallback ? { fallback: this.lastFallback } : {}),
      attested: this.attestations.status(),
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
