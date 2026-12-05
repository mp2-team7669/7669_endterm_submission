// @pipeline near-ai
/**
 * NEAR AI Cloud attestation, cached (docs/tasks/harness-pipeline.md WP4). Node only: runs in the sidecar.
 *
 * Both NEAR routes use it: the Routstr node (routstr.ts, paid with the zkAPI note) and the user's own NEAR AI key
 * (nearKey.ts, the fallback). The report is fetched by this client over tor-js, never from the node, and must pass
 * attest.ts (DCAP-verified TDX quotes of the gateway and the model, the binding checks, the pins, the GPU evidence).
 * It gives the model key every message is sealed to (E2EE v2), the gateway's TLS key fingerprint the node route pins
 * its TLS session to, and the gateway's OHTTP key config the own-key route seals each request to.
 * A passed check is re-fetched every ATTESTATION_TTL_MS; a failed one is never cached.
 */
import type { TcbStatus } from "@phala/dcap-qvl";
import { DEFAULT_ACCEPTED_TCB } from "../security/switches";
import { attestModel, type AttestationResult } from "./attest";
import { IntelCollateral } from "./dcap";
import type { AttestationPins } from "./pinSchema";
import type { TorFetcher } from "./tor";

export const NEAR_BASE_URL = "https://cloud-api.near.ai/v1";
/** DECISION(attestation-ttl): how long a passed attestation check is trusted before it is fetched again. */
export const ATTESTATION_TTL_MS = 60 * 60 * 1000;

export interface NearAttestationsOptions {
  tor: Pick<TorFetcher, "fetch" | "freshCircuit">;
  baseUrl?: string;
  now?: () => number;
  /** attestation.acceptedTcb from paws.security.json, read on each check; unset -> DEFAULT_ACCEPTED_TCB. */
  acceptedTcb?: (() => readonly TcbStatus[] | undefined) | undefined;
  /** attestation.pins from paws.security.json; none = nothing passes. */
  pins?: (() => AttestationPins | undefined) | undefined;
  /** For tests: replaces the whole attestation check. */
  attest?: (model: string) => Promise<AttestationResult>;
  /** For tests: the attestation nonce (a recorded report is bound to its own nonce). */
  attestNonce?: () => Buffer;
}

export class NearAttestations {
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly attestations = new Map<string, AttestationResult>();
  private readonly pending = new Map<string, Promise<AttestationResult>>();
  /** Intel collateral for DCAP, fetched over the same Tor client and cached in memory. */
  private readonly collateral: IntelCollateral;

  constructor(private readonly opts: NearAttestationsOptions) {
    this.baseUrl = (opts.baseUrl ?? NEAR_BASE_URL).replace(/\/$/, "");
    this.now = opts.now ?? Date.now;
    this.collateral = new IntelCollateral(opts.tor);
  }

  /** The cached attestation results, for `llm.warm` / status. */
  status(): Record<string, { ok: boolean; checkedAt: number; detail: string }> {
    return Object.fromEntries([...this.attestations].map(([m, a]) => [m, { ok: a.ok, checkedAt: a.checkedAt, detail: a.detail }]));
  }

  /** A fresh passed check, or a new one. Concurrent calls share one fetch. Failures are not cached. */
  async attestation(model: string): Promise<AttestationResult> {
    const known = this.attestations.get(model);
    if (known?.ok && this.now() - known.checkedAt < ATTESTATION_TTL_MS) return known;
    let p = this.pending.get(model);
    if (!p) {
      const nonce = this.opts.attestNonce?.();
      const check = (m: string) =>
        attestModel(this.opts.tor, m, {
          baseUrl: this.baseUrl,
          now: this.now,
          collateral: this.collateral,
          acceptedTcb: this.opts.acceptedTcb?.() ?? DEFAULT_ACCEPTED_TCB,
          pins: this.opts.pins?.(),
          ...(nonce ? { nonce } : {}),
        });
      p = (this.opts.attest ?? check)(model);
      this.pending.set(model, p);
    }
    try {
      const r = await p;
      this.attestations.set(model, r);
      return r;
    } finally {
      this.pending.delete(model);
    }
  }

  /** Drops a model's cached check: the next use fetches a fresh one. */
  drop(model: string): void {
    this.attestations.delete(model);
  }

  /** Drops every cached check (the gateway's OHTTP key config is shared by every model). */
  clear(): void {
    this.attestations.clear();
  }
}
