/**
 * A scripted LlmTransport for tests. It runs the masking gate's last scan on every message it
 * receives and THROWS if anything is unmasked, so a test that lets an address, ENS name, hash,
 * secret or known slot value reach "the model" fails (docs/tasks/harness-pipeline.md §5).
 */
import type { LlmPlan, LlmRequest, LlmResponse, LlmTransport, LlmErrorKind } from "../../../schemas/harness";
import type { EntityVault } from "../entities";
import { scanLeftovers } from "../mask";

export type ScriptStep = LlmResponse | ((req: LlmRequest) => LlmResponse);

export class UnmaskedInputError extends Error {
  override name = "UnmaskedInputError";
}

export class FakeLlmTransport implements LlmTransport {
  readonly requests: LlmRequest[] = [];
  private readonly script: ScriptStep[];

  /** `vault`: also check the session's known values, not only the patterns. */
  constructor(script: readonly ScriptStep[], private readonly vault?: EntityVault) {
    this.script = [...script];
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    for (const [i, m] of req.messages.entries()) {
      // as the sidecar does: the system prompt is checked for values, not for part of a phrase
      const leaks = scanLeftovers(m.content, this.vault, [], { ownText: m.role === "system" });
      if (leaks.length) throw new UnmaskedInputError(`message ${i} (${m.role}) reached the model unmasked: ${leaks.join(", ")}`);
    }
    this.requests.push(req);
    const step = this.script.shift();
    if (!step) throw new Error(`FakeLlmTransport: no scripted reply left for call ${this.requests.length}`);
    return typeof step === "function" ? step(req) : step;
  }

  /** Scripted replies not used yet. */
  get remaining(): number {
    return this.script.length;
  }
}

/** A successful reply carrying a plan (or any raw text, to test repairs). */
export function reply(plan: LlmPlan | string, model = "fake-main"): LlmResponse {
  return { ok: true, content: typeof plan === "string" ? plan : JSON.stringify(plan), model, latencyMs: 1 };
}

const RETRYABLE: Record<LlmErrorKind, boolean> = {
  network: true,
  timeout: true,
  unavailable: true,
  rate_limited: true,
  bad_request: false,
  auth: false,
  quota: false,
  attestation: false,
  refused_unmasked: false,
  tampered: false,
};

/** A failed call. */
export function failure(kind: LlmErrorKind, status?: number): LlmResponse {
  return {
    ok: false,
    error: { kind, retryable: RETRYABLE[kind], ...(status === undefined ? {} : { status }), message: `fake ${kind}` },
    latencyMs: 1,
  };
}
