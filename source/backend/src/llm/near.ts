/**
 * NEAR AI Cloud chat completions over Tor (docs/tasks/harness-pipeline.md WP4). Node only: runs in
 * the sidecar, the only process that holds NEARAI_API_KEY.
 *
 *   POST {base}/chat/completions   Authorization: Bearer <key>   (OpenAI-compatible)
 *
 * - Nothing is sent before the model's attestation check passed (attest.ts), re-checked every
 *   ATTESTATION_TTL_MS. A failed check -> error "attestation", nothing sent.
 * - Every message is scanned once more (mask.ts scanLeftovers): the MaskedText brand does not survive
 *   the bridge, so the sidecar refuses unmasked text itself ("refused_unmasked").
 * - response_format: NEAR documents structured outputs per model but not the request field, so we
 *   send json_schema. If a model answers 400 ABOUT response_format, we resend without it and use
 *   plain JSON for that model for the rest of the sidecar's life (logged once, model id and mode
 *   only). Any other 400 is returned as bad_request. Validation of the reply is ours anyway.
 * - Errors carry our own words, status and the API's error.type only: never the request, the key or
 *   the API's message text.
 * - No streaming. No retries here: the LLM loop decides (it sees the kind and `retryable`).
 */
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { scanLeftovers } from "../pipeline/harness/mask";
import type { LlmErrorKind, LlmRequestWire, LlmResponse } from "../schemas/harness";
import { attestModel, type AttestationResult } from "./attest";
import type { TorFetcher } from "./tor";
import { logger } from "../utils/logger";

export const NEAR_BASE_URL = "https://cloud-api.near.ai/v1";
/** DECISION(attestation-ttl): how long a passed attestation check is trusted before it is fetched again. */
export const ATTESTATION_TTL_MS = 60 * 60 * 1000;

const Completion = z.looseObject({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z.array(z.looseObject({ message: z.looseObject({ content: z.string().nullable().optional() }) })).min(1),
  usage: z.looseObject({ prompt_tokens: z.number().int().min(0), completion_tokens: z.number().int().min(0) }).optional(),
});

const ApiError = z.looseObject({
  error: z.looseObject({ type: z.string().nullish(), code: z.string().nullish(), param: z.string().nullish(), message: z.string().nullish() }),
});

export type ResponseFormatMode = "json_schema" | "plain_json";

const FORMAT_WORDS = /response_format|json_schema|structured[ _-]?output|guided[ _-]?(?:json|decoding)/i;

/**
 * Is this 400 about response_format? Only then does the client drop the field and resend. Decided from
 * the API's error object (param / code / type / message); the text is only matched, never returned.
 */
export function isResponseFormatRejection(body: unknown): boolean {
  const e = ApiError.safeParse(body).data?.error;
  if (!e) return false;
  return [e.param, e.code, e.type, e.message].some((v) => typeof v === "string" && FORMAT_WORDS.test(v));
}

export interface NearClientOptions {
  tor: TorFetcher;
  /** Read when a call is made, so a key added to .env.local works without a restart. */
  apiKey: () => string | undefined;
  baseUrl?: string;
  now?: () => number;
  /** For tests. */
  attest?: (model: string) => Promise<AttestationResult>;
}

export class NearClient {
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly attestations = new Map<string, AttestationResult>();
  private readonly pendingAttestations = new Map<string, Promise<AttestationResult>>();
  /** Per model, for the life of the sidecar: did it accept response_format (json_schema) or not (plain_json)? */
  private readonly formatMode = new Map<string, ResponseFormatMode>();

  constructor(private readonly opts: NearClientOptions) {
    this.baseUrl = (opts.baseUrl ?? NEAR_BASE_URL).replace(/\/$/, "");
    this.now = opts.now ?? Date.now;
  }

  /** The request mode each model ended up in (unset until its first answered call). */
  responseFormatModes(): Record<string, ResponseFormatMode> {
    return Object.fromEntries(this.formatMode);
  }

  /** Records a model's mode; logs once per model when it is first decided (model id and mode only). */
  private setFormatMode(model: string, mode: ResponseFormatMode): void {
    if (this.formatMode.get(model) === mode) return;
    const first = !this.formatMode.has(model);
    this.formatMode.set(model, mode);
    if (first || mode === "plain_json") logger.info(`[llm] ${model}: ${mode === "json_schema" ? "structured output (response_format json_schema)" : "plain JSON in the text (response_format refused)"}`);
  }

  /** The cached attestation results, for `llm.warm` / status. */
  attestationStatus(): Record<string, { ok: boolean; checkedAt: number; detail: string }> {
    return Object.fromEntries([...this.attestations].map(([m, a]) => [m, { ok: a.ok, checkedAt: a.checkedAt, detail: a.detail }]));
  }

  /** A fresh passed check, or a new one. Concurrent calls share one fetch. Failures are not cached. */
  async attestation(model: string): Promise<AttestationResult> {
    const known = this.attestations.get(model);
    if (known?.ok && this.now() - known.checkedAt < ATTESTATION_TTL_MS) return known;
    let p = this.pendingAttestations.get(model);
    if (!p) {
      p = (this.opts.attest ?? ((m) => attestModel(this.opts.tor, m, { baseUrl: this.baseUrl, now: this.now })))(model);
      this.pendingAttestations.set(model, p);
    }
    try {
      const r = await p;
      this.attestations.set(model, r);
      return r;
    } finally {
      this.pendingAttestations.delete(model);
    }
  }

  async complete(req: LlmRequestWire): Promise<LlmResponse> {
    const t0 = performance.now();
    const fail = (kind: LlmErrorKind, message: string, retryable: boolean, status?: number): LlmResponse => ({
      ok: false,
      error: { kind, retryable, message: message.slice(0, 300), ...(status === undefined ? {} : { status }) },
      latencyMs: Math.round(performance.now() - t0),
    });

    // last check before anything leaves the device
    for (const m of req.messages) {
      const leaks = scanLeftovers(m.content);
      if (leaks.length) return fail("refused_unmasked", `refused to send unmasked ${leaks.join(", ")}`, false);
    }
    const key = this.opts.apiKey()?.trim();
    if (!key) return fail("auth", "NEARAI_API_KEY is not set in .env.local", false);

    if (req.freshCircuit) this.opts.tor.freshCircuit();
    const att = await this.attestation(req.model);
    if (!att.ok) {
      return att.transient
        ? fail("network", `the attestation report could not be fetched: ${att.detail}`, true)
        : fail("attestation", `model attestation failed: ${att.detail}`, false);
    }

    let useFormat = req.responseSchema !== undefined && this.formatMode.get(req.model) !== "plain_json";
    let res = await this.post(req, key, useFormat);
    if (res.kind === "response" && useFormat && res.status === 400 && isResponseFormatRejection(res.body)) {
      // This model does not take response_format: plain JSON in the text from now on, for the
      // rest of the sidecar's life. Any other 400 is a real error and is returned below.
      this.setFormatMode(req.model, "plain_json");
      useFormat = false;
      res = await this.post(req, key, false);
    }
    if (res.kind === "error") {
      return res.timeout ? fail("timeout", "no reply in time", true) : fail("network", `network error over Tor (${res.name})`, true);
    }

    const { response: r, body } = res;
    if (r.ok && useFormat) this.setFormatMode(req.model, "json_schema");
    if (!r.ok) {
      const type = ApiError.safeParse(body).data?.error.type ?? null;
      const what = `HTTP ${r.status}${type ? ` ${type}` : ""}`;
      if (r.status === 401 || r.status === 403) return fail("auth", `the API key was refused (${what})`, false, r.status);
      if (r.status === 402) return fail("quota", `no credits left on the API key (${what})`, false, r.status);
      if (r.status === 429) {
        return type === "service_overloaded"
          ? fail("unavailable", `the model is overloaded (${what})`, true, r.status)
          : fail("rate_limited", `rate limited (${what})`, true, r.status);
      }
      if (r.status >= 500) return fail("unavailable", `the model service failed (${what})`, true, r.status);
      return fail("bad_request", `the request was refused (${what})`, false, r.status);
    }

    const parsed = Completion.safeParse(body);
    const content = parsed.success ? parsed.data.choices[0]!.message.content : undefined;
    if (typeof content !== "string") return fail("unavailable", "the model returned no text", true, r.status);
    return {
      ok: true,
      content: content.slice(0, 100_000),
      model: parsed.data!.model ?? req.model,
      latencyMs: Math.round(performance.now() - t0),
      ...(parsed.data!.usage
        ? { usage: { promptTokens: parsed.data!.usage.prompt_tokens, completionTokens: parsed.data!.usage.completion_tokens } }
        : {}),
    };
  }

  private async post(
    req: LlmRequestWire,
    key: string,
    withFormat: boolean,
  ): Promise<{ kind: "response"; response: Response; status: number; body: unknown } | { kind: "error"; timeout: boolean; name: string }> {
    const body = {
      model: req.model,
      messages: req.messages,
      stream: false,
      temperature: 0,
      ...(req.maxTokens ? { max_completion_tokens: req.maxTokens } : {}),
      ...(withFormat ? { response_format: { type: "json_schema", json_schema: { name: "paws_plan", strict: false, schema: req.responseSchema } } } : {}),
    };
    try {
      const response = await this.opts.tor.fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json", "x-no-aliasing": "true" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(req.timeoutMs),
      });
      let parsedBody: unknown;
      try {
        parsedBody = await response.json();
      } catch {
        parsedBody = null;
      }
      return { kind: "response", response, status: response.status, body: parsedBody };
    } catch (e) {
      const name = e instanceof Error ? e.name : "Error";
      return { kind: "error", timeout: name === "TimeoutError" || name === "AbortError", name: name.replace(/[^\w]/g, "").slice(0, 40) };
    }
  }
}
