/**
 * The sidecar's LLM service: one warm Tor client and one NEAR client for the life of the process.
 * Used by the bridge methods `llm.complete` and `llm.warm` (server/bridge.ts). Node only.
 *
 * Tor starts on the first `llm.warm` (the app calls it at startup) or the first `llm.complete`, not
 * when the sidecar starts: the sidecar also serves wallets, sends and tests that must not open Tor
 * connections. It is closed when the process exits.
 */
import type { TcbStatus } from "@phala/dcap-qvl";
import { LlmRequestWire, type LlmResponse, type LlmStatus } from "../schemas/harness";
import { NearClient } from "./near";
import { createTorFetcher, type TorFetcher } from "./tor";
import type { WebSearchStatus } from "../web/search";

export interface LlmServiceOptions {
  /** NEARAI_API_KEY, read on each call (from the environment or .env.local). Never logged or returned. */
  apiKey: () => string | undefined;
  /** Models to attest on warm-up (pipeline.models main and fallback). */
  models: () => string[];
  /** attestation.acceptedTcb from paws.security.json. */
  acceptedTcb?: () => readonly TcbStatus[] | undefined;
  /** Web search's state, reported with the LLM's (the sidecar's web.search). */
  webSearch?: () => WebSearchStatus;
  tor?: TorFetcher;
  near?: NearClient;
}

export class LlmService {
  private readonly tor: TorFetcher;
  private readonly near: NearClient;

  constructor(private readonly opts: LlmServiceOptions) {
    this.tor = opts.tor ?? createTorFetcher();
    this.near = opts.near ?? new NearClient({ tor: this.tor, apiKey: opts.apiKey, acceptedTcb: opts.acceptedTcb });
  }

  /** One LLM call. Bad input is an error result, never a throw. */
  async complete(params: unknown): Promise<LlmResponse> {
    const req = LlmRequestWire.safeParse(params);
    if (!req.success) return { ok: false, error: { kind: "bad_request", retryable: false, message: "invalid llm.complete request" }, latencyMs: 0 };
    try {
      return await this.near.complete(req.data);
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
      attested: this.near.attestationStatus(),
      ...(this.opts.webSearch ? { webSearch: this.opts.webSearch() } : {}),
    };
  }

  close(): void {
    this.tor.close();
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
