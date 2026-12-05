// @pipeline near-ai
/**
 * NEAR AI Cloud chat completions over Tor (docs/tasks/harness-pipeline.md WP4). Node only: runs in
 * the sidecar, the only process that holds NEARAI_API_KEY.
 *
 *   POST {origin}/ohttp   content-type: message/ohttp-req   (RFC 9458; inside: POST {base}/chat/completions,
 *                         Authorization: Bearer <key>, OpenAI-compatible)
 *
 * - Nothing is sent before the model's attestation check passed (attest.ts: DCAP-verified TDX quotes of the gateway
 *   and the model plus the binding checks), re-checked every ATTESTATION_TTL_MS. A failed check -> error
 *   "attestation", nothing sent.
 * - Every message content is encrypted (e2ee.ts, NEAR E2EE v2) to the ATTESTED model key, which is pinned
 *   (X-Model-Pub-Key): an honest gateway answers 421 rather than routing elsewhere. The reply is decrypted with a
 *   fresh per-request key; one that doesn't decrypt is refused ("attestation"). Protects against passive readers only:
 *   an active gateway can swap X-Client-Pub-Key or inject messages (PLACEHOLDER(e2ee-v3)). No plaintext fallback.
 * - The whole request (path, headers incl. the API key, body) travels as Oblivious HTTP (ohttp.ts) to the ATTESTED
 *   gateway key config; a missing or failing OHTTP path sends nothing. Nothing without genuine TEE hardware between
 *   us and the gateway can read or change it; the measurements are pinned (pins.ts), but a front running NEAR's exact
 *   composes on its own TDX hardware passes (NEAR's KMS allows any device, TODO(security)). A front can still add an
 *   outer Authorization (NEAR lets it override ours) or replay a request.
 * - Every reply's signature (signature.ts) must verify with the attested model key over exactly the body we sent and
 *   the bytes we received, else it is not used ("attestation"); fetched through the same OHTTP path.
 * - 421 (the pinned key is no longer served): re-attest (at most once a minute per model) and resend once.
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
import type { TcbStatus } from "@phala/dcap-qvl";
import { z } from "zod";
import { scanLeftovers } from "../pipeline/harness/mask";
import type { LlmErrorKind, LlmRequestWire, LlmResponse } from "../schemas/harness";
import { DEFAULT_ACCEPTED_TCB } from "../security/switches";
import { attestModel, type AttestationResult } from "./attest";
import type { AttestationPins } from "./pinSchema";
import { IntelCollateral } from "./dcap";
import { E2eeFailure, encryptTo, newClientKey, type ClientKey } from "./e2ee";
import { bhttpRequest, bhttpResponse, encapsulate, OhttpFailure } from "./ohttp";
import { replySignatureProblem } from "./signature";
import type { TorFetcher } from "./tor";
import { logger } from "../utils/logger";

export const NEAR_BASE_URL = "https://cloud-api.near.ai/v1";
/** DECISION(attestation-ttl): how long a passed attestation check is trusted before it is fetched again. */
export const ATTESTATION_TTL_MS = 60 * 60 * 1000;
/** After a 421, a model is re-attested at most this often (llmLoop retries `unavailable`). */
export const REATTEST_AFTER_421_MS = 60 * 1000;
/** A reply's signature is cached by the proxy that served it; another replica answers 404. */
export const SIGNATURE_TRIES = 3;
/** Each signature request's timeout (it is small; a stuck one shouldn't cost the whole LLM timeout three times). */
export const SIGNATURE_TIMEOUT_MS = 20_000;

/** JSON from a reply body, or null. */
function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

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
  /** attestation.acceptedTcb from paws.security.json, read on each check; unset -> DEFAULT_ACCEPTED_TCB. */
  acceptedTcb?: (() => readonly TcbStatus[] | undefined) | undefined;
  /** attestation.pins from paws.security.json; none = nothing passes. */
  pins?: (() => AttestationPins | undefined) | undefined;
  /** For tests: replaces the whole attestation check. */
  attest?: (model: string) => Promise<AttestationResult>;
  /** For tests: the attestation nonce (a recorded report is bound to its own nonce). */
  attestNonce?: () => Buffer;
}

export class NearClient {
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly attestations = new Map<string, AttestationResult>();
  private readonly pendingAttestations = new Map<string, Promise<AttestationResult>>();
  /** Per model, for the life of the sidecar: did it accept response_format (json_schema) or not (plain_json)? */
  private readonly formatMode = new Map<string, ResponseFormatMode>();
  /** Intel collateral for DCAP, fetched over the same Tor client and cached in memory. */
  private readonly collateral: IntelCollateral;
  /** When each model was last re-attested because of a 421. */
  private readonly reattestedAt = new Map<string, number>();

  constructor(private readonly opts: NearClientOptions) {
    this.baseUrl = (opts.baseUrl ?? NEAR_BASE_URL).replace(/\/$/, "");
    this.now = opts.now ?? Date.now;
    this.collateral = new IntelCollateral(opts.tor);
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
    const refused = (a: AttestationResult) =>
      a.transient ? fail("network", `the attestation report could not be fetched: ${a.detail}`, true) : fail("attestation", `model attestation failed: ${a.detail}`, false);
    if (!att.ok) return refused(att);
    // attestModel sets modelKey on every passed check; without one nothing can be encrypted, so nothing is sent.
    if (!att.modelKey || !att.gatewayOhttpKeyConfig) return fail("attestation", "no attested model key or OHTTP key config", false);
    let pinned = { modelKey: att.modelKey, ohttp: att.gatewayOhttpKeyConfig };

    // One encrypted request; a 421 (the pinned key is no longer served) re-attests at most once a minute and resends once.
    const send = async (withFormat: boolean) => {
      const r = await this.post(req, key, withFormat, pinned);
      if (r.kind !== "response" || r.status !== 421) return r;
      const last = this.reattestedAt.get(req.model);
      if (last !== undefined && this.now() - last < REATTEST_AFTER_421_MS) return r;
      this.reattestedAt.set(req.model, this.now());
      this.attestations.delete(req.model);
      const again = await this.attestation(req.model);
      if (!again.ok || !again.modelKey || !again.gatewayOhttpKeyConfig) return { kind: "refused" as const, att: { ...again, ok: false } };
      pinned = { modelKey: again.modelKey, ohttp: again.gatewayOhttpKeyConfig };
      return this.post(req, key, withFormat, pinned);
    };

    let useFormat = req.responseSchema !== undefined && this.formatMode.get(req.model) !== "plain_json";
    let res = await send(useFormat);
    if (res.kind === "response" && useFormat && res.status === 400 && isResponseFormatRejection(res.body)) {
      // This model does not take response_format: plain JSON in the text from now on, for the
      // rest of the sidecar's life. Any other 400 is a real error and is returned below.
      this.setFormatMode(req.model, "plain_json");
      useFormat = false;
      res = await send(false);
    }
    if (res.kind === "refused") return refused(res.att);
    if (res.kind === "unsealable") return fail("attestation", "the attested model key can't be encrypted to", false);
    if (res.kind === "ohttp") {
      // The OHTTP layer failed; the gateway config is shared by every model, so every cached check is dropped.
      if (res.outcome === "attestation") this.attestations.clear();
      return fail(res.outcome, res.detail, res.outcome === "unavailable", res.status);
    }
    if (res.kind === "error") {
      return res.timeout ? fail("timeout", "no reply in time", true) : fail("network", `network error over Tor (${res.name})`, true);
    }

    const { status, body } = res;
    const ok = status >= 200 && status < 300;
    if (ok && useFormat) this.setFormatMode(req.model, "json_schema");
    if (!ok) {
      const type = ApiError.safeParse(body).data?.error.type ?? null;
      const what = `HTTP ${status}${type ? ` ${type}` : ""}`;
      if (status === 401 || status === 403) return fail("auth", `the API key was refused, or replaced in transit (${what})`, false, status);
      if (status === 402) return fail("quota", `no credits left on the API key (${what})`, false, status);
      if (status === 421) return fail("unavailable", `the attested model key is no longer served (${what})`, true, status);
      if (status === 429) {
        return type === "service_overloaded"
          ? fail("unavailable", `the model is overloaded (${what})`, true, status)
          : fail("rate_limited", `rate limited (${what})`, true, status);
      }
      if (status >= 500) return fail("unavailable", `the model service failed (${what})`, true, status);
      return fail("bad_request", `the request was refused (${what})`, false, status);
    }

    const reply = Completion.safeParse(body).data;
    const sealed = reply?.choices[0]!.message.content;
    if (!reply || typeof sealed !== "string" || sealed === "") return fail("unavailable", "the model returned no text", true, status);
    let content: string;
    try {
      content = res.client.open(sealed);
    } catch {
      // Not encrypted to our key (or tampered with): nothing usable, and the cached check is dropped.
      this.attestations.delete(req.model);
      return fail("attestation", "the reply failed decryption (not encrypted to our per-request key)", false, status);
    }
    // Only a reply signed by the attested model key, over exactly what we sent and received, is used.
    const unsigned = reply.id ? await this.signatureProblem(req, key, pinned, reply.id, res.sent, res.bytes) : { invalid: false, why: "the reply has no id to fetch its signature by" };
    if (unsigned) {
      // A signature that doesn't verify means the cached key is wrong: drop the check, as for a reply that won't decrypt.
      if (unsigned.invalid) this.attestations.delete(req.model);
      logger.warn(`[llm] ${req.model}: reply refused: ${unsigned.why}`);
      return fail("attestation", unsigned.why, false, status);
    }
    return {
      ok: true,
      content,
      model: reply.model ?? req.model,
      latencyMs: Math.round(performance.now() - t0),
      ...(reply.usage
        ? { usage: { promptTokens: reply.usage.prompt_tokens, completionTokens: reply.usage.completion_tokens } }
        : {}),
    };
  }

  /**
   * One request: message contents encrypted to the attested model key (E2EE, with a fresh client key for the reply),
   * the whole request then sent as Oblivious HTTP to the attested gateway key config (a fresh encapsulation each call).
   * `sent` and the reply's `bytes` are what the reply's signature covers.
   */
  private async post(
    req: LlmRequestWire,
    key: string,
    withFormat: boolean,
    pinned: { modelKey: string; ohttp: string },
  ): Promise<
    | { kind: "response"; status: number; body: unknown; bytes: Buffer; sent: Buffer; client: ClientKey }
    | { kind: "error"; timeout: boolean; name: string }
    | { kind: "unsealable" }
    | { kind: "ohttp"; outcome: "attestation" | "unavailable" | "bad_request"; detail: string; status?: number }
  > {
    let messages: { role: string; content: string }[];
    try {
      messages = req.messages.map((m) => ({ role: m.role, content: encryptTo(pinned.modelKey, m.content) }));
    } catch (e) {
      if (e instanceof E2eeFailure) return { kind: "unsealable" };
      throw e;
    }
    const client = newClientKey();
    const body = {
      model: req.model,
      messages,
      stream: false,
      temperature: 0,
      ...(req.maxTokens ? { max_completion_tokens: req.maxTokens } : {}),
      ...(withFormat ? { response_format: { type: "json_schema", json_schema: { name: "paws_plan", strict: false, schema: req.responseSchema } } } : {}),
    };
    const sent = Buffer.from(JSON.stringify(body), "utf8");
    const headers = {
      "content-type": "application/json",
      "x-no-aliasing": "true",
      "x-signing-algo": "ed25519",
      "x-client-pub-key": client.publicHex,
      "x-model-pub-key": pinned.modelKey,
      "x-encryption-version": "2",
      "x-encrypt-all-fields": "true",
    };
    const r = await this.sealed("POST", "/chat/completions", headers, sent, key, pinned.ohttp, req.timeoutMs);
    if (r.kind !== "response") return r;
    return { kind: "response", status: r.status, body: parseJson(r.bytes), bytes: r.bytes, sent, client };
  }

  /** One request inside Oblivious HTTP to the attested gateway key config; the API key travels inside. */
  private async sealed(
    method: string,
    path: string,
    headers: Record<string, string>,
    content: Buffer,
    key: string,
    ohttpConfig: string,
    timeoutMs: number,
  ): Promise<
    | { kind: "response"; status: number; bytes: Buffer }
    | { kind: "error"; timeout: boolean; name: string }
    | { kind: "ohttp"; outcome: "attestation" | "unavailable" | "bad_request"; detail: string; status?: number }
  > {
    const base = new URL(this.baseUrl);
    const inner = bhttpRequest(method, base.host, `${base.pathname}${path}`, { authorization: `Bearer ${key}`, accept: "application/json", ...headers }, content);
    let sealed: ReturnType<typeof encapsulate>;
    try {
      sealed = encapsulate(ohttpConfig, inner);
    } catch (e) {
      if (e instanceof OhttpFailure) return { kind: "ohttp", outcome: "attestation", detail: "the attested OHTTP key config can't be encrypted to" };
      throw e;
    }
    let status: number;
    let contentType: string;
    let bytes: Buffer;
    try {
      const response = await this.opts.tor.fetch(`${base.origin}/ohttp`, {
        method: "POST",
        headers: { "content-type": "message/ohttp-req" },
        body: sealed.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      contentType = response.headers.get("content-type") ?? "";
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (e) {
      const name = e instanceof Error ? e.name : "Error";
      return { kind: "error", timeout: name === "TimeoutError" || name === "AbortError", name: name.replace(/[^\w]/g, "").slice(0, 40) };
    }

    if (status === 200 && contentType.startsWith("message/ohttp-res")) {
      let res: ReturnType<typeof bhttpResponse>;
      try {
        res = bhttpResponse(sealed.open(bytes));
      } catch (e) {
        if (!(e instanceof OhttpFailure)) throw e;
        return { kind: "ohttp", outcome: "attestation", detail: "the reply failed OHTTP decryption (not from the attested gateway)", status };
      }
      return { kind: "response", status: res.status, bytes: res.content };
    }
    if (status === 429 || status >= 500) return { kind: "ohttp", outcome: "unavailable", detail: `the OHTTP gateway failed (HTTP ${status})`, status };
    // NEAR's words for a request it couldn't decode after decrypting it: our encoding bug, not an attack.
    if (status === 400 && bytes.toString("utf8").includes("Invalid Binary HTTP request")) {
      return { kind: "ohttp", outcome: "bad_request", detail: "the OHTTP gateway could not decode our request (HTTP 400)", status };
    }
    return { kind: "ohttp", outcome: "attestation", detail: `the OHTTP request was refused (HTTP ${status}): the gateway may no longer hold the attested key`, status };
  }

  /**
   * The reply's signature (signature.ts), fetched through the same attested OHTTP path. null when it verifies with
   * the attested model key over exactly what we sent and received; `invalid` when what came back is wrong (the cached
   * check is then dropped) rather than missing. The signature lives in the serving proxy's memory, so another replica
   * can answer 404: a 404, a 5xx or a network error is asked again, up to SIGNATURE_TRIES times.
   */
  private async signatureProblem(
    req: LlmRequestWire,
    key: string,
    pinned: { modelKey: string; ohttp: string },
    chatId: string,
    sent: Buffer,
    received: Buffer,
  ): Promise<{ invalid: boolean; why: string } | null> {
    const path = `/signature/${encodeURIComponent(chatId)}?model=${encodeURIComponent(req.model)}&signing_algo=ed25519`;
    let why = "the reply's signature could not be fetched";
    for (let i = 0; i < SIGNATURE_TRIES; i++) {
      const r = await this.sealed("GET", path, {}, Buffer.alloc(0), key, pinned.ohttp, Math.min(req.timeoutMs, SIGNATURE_TIMEOUT_MS));
      if (r.kind === "ohttp" && r.outcome === "attestation") {
        this.attestations.clear(); // the gateway config is shared by every model
        return { invalid: true, why: r.detail };
      }
      if (r.kind === "response" && r.status === 200) {
        const problem = replySignatureProblem(parseJson(r.bytes), { model: req.model, request: sent, response: received, modelKey: pinned.modelKey });
        return problem ? { invalid: true, why: problem } : null;
      }
      why = r.kind === "error" ? `the reply's signature could not be fetched (${r.name})` : `the reply's signature was not served (HTTP ${r.status ?? "?"})`;
      const again = r.kind === "error" || r.status === 404 || (r.status ?? 0) >= 500;
      if (!again) break;
    }
    return { invalid: false, why };
  }

}
