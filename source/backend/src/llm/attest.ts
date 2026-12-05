// @pipeline near-ai
/**
 * The attestation check for a NEAR AI Cloud model and its gateway, run in the sidecar over Tor before anything is sent.
 *
 *   GET /v1/attestation/report?model=<id>&provider=near&signing_algo=ed25519&nonce=<32 random bytes hex>&include_tls_fingerprint=true
 *
 * The gateway_attestation and EVERY model_attestations entry must pass (instances of a model share one key):
 *   1. it parses, is ed25519, echoes our nonce, and its key (signing_address) is 32 bytes; a model entry's
 *      signing_public_key (the key E2EE encrypts to) equals it, and all model entries carry the same key
 *   2. DCAP (dcap.ts): the quote verifies against our Intel root with an accepted TCB status
 *   then, on the VERIFIED quote:
 *   3. report_data = key || our nonce, or (include_tls_fingerprint=true) SHA-256(key || tls_cert_fingerprint) || our
 *      nonce, raw bytes (docs.near.ai quote-nonce-signer; live 2026-11-30: the gateway and every model quote). Only the
 *      hash form makes the gateway's TLS fingerprint attested: routstr.ts pins the TLS session to it, and refuses
 *      without it.
 *   4. TDX debug mode is off (td_attributes bit 0)
 *   5. MRCONFIGID = 01 || SHA-256(app_compose) || 15 zero bytes (app_compose required)
 *   6. RTMR3 replays from the event log (imr 3 events)
 *   7. models only: nvidia_payload carries our nonce, and every GPU's evidence passes gpu.ts (its certificate chain to
 *      NVIDIA's pinned device root, its SPDM report signed over our nonce, distinct GPUs, the pinned driver, vBIOS and
 *      measurements); not bound to the VM (nonce only), no revocation (OCSP) yet
 *   8. the gateway's ohttp_attestation (top level), required: every request is sent through it (ohttp.ts). It and
 *      a model's, when present in its entry, must be signed with Ed25519 by that attested key over its key_config,
 *      which equals the ohttp_key_config next to it and parses strictly as an RFC 9458 X25519 key config.
 *
 *   9. the pins (pins.ts): MRTD, RTMR0-2, os-image-hash, app-id, the KMS identity and a compose template hash, per
 *      role, from the verified quote and the event log's boot section; none configured = nothing passes.
 *
 * Not proven yet, TODO(security), PLACEHOLDER(attestation-full): the model workload (deployed at runtime, not
 * measured), runtime config, the gateway's side containers, that NEAR's KMS serves only NEAR's machines (its app
 * policy allows any device, so a front running NEAR's exact composes on its own TDX hardware passes), that the GPUs
 * are the VM's, GPU revocation and NVIDIA's live reference values. Each reply's signature is checked in routstr.ts.
 */
import { createHash, randomBytes } from "node:crypto";
import type { TcbStatus } from "@phala/dcap-qvl";
import { z } from "zod";
import { CollateralUnavailable, DcapFailure, IntelCollateral, verifyQuote, type VerifiedTd } from "./dcap";
import { checkGpus, GpuFailure } from "./gpu";
import { checkPins, PinFailure, type Role } from "./pins";
import { verifyEd25519 } from "./signature";
import type { AttestationPins } from "./pinSchema";
import type { TorFetcher } from "./tor";
import { logger } from "../utils/logger";

export interface AttestationResult {
  ok: boolean;
  model: string;
  checkedAt: number;
  /** The attested model key (ed25519, hex), the one E2EE encrypts to; null unless ok. */
  modelKey: string | null;
  /** The attested gateway key (ed25519, hex); null unless ok. */
  gatewayKey: string | null;
  /** SHA-256 of the gateway's TLS public key (SPKI, hex), bound in its verified quote; null unless ok and bound. */
  gatewayTlsFingerprint: string | null;
  /** The gateway's OHTTP key config (hex), verified against gatewayKey; null unless ok. */
  gatewayOhttpKeyConfig: string | null;
  /** The model's OHTTP key config (hex), verified against modelKey; null when absent or not ok. */
  modelOhttpKeyConfig: string | null;
  /** Short reason, our words only (never the report's text). */
  detail: string;
  /** The report or Intel's collateral could not be fetched (network, 5xx, 429): worth retrying, not evidence of a bad model. */
  transient: boolean;
  /** The verified quotes' TCB status (unique, comma-separated, gateway included), or null when DCAP did not pass. */
  tcbStatus: string | null;
  advisoryIds: string[];
}

const Attestation = z.looseObject({
  signing_address: z.string(),
  signing_algo: z.string().optional(),
  request_nonce: z.string(),
  intel_quote: z.string(),
  event_log: z.unknown().optional(),
  info: z.unknown().optional(),
  tls_cert_fingerprint: z.string().optional(),
});
type Attestation = z.infer<typeof Attestation>;

const ModelAttestation = Attestation.extend({
  signing_public_key: z.string().optional(),
  nvidia_payload: z.unknown().optional(),
  ohttp_key_config: z.string().optional(),
  ohttp_attestation: z.unknown().optional(),
});
type ModelAttestation = z.infer<typeof ModelAttestation>;

const OhttpAttestation = z.looseObject({ signing_algo: z.string(), signing_key: z.string(), key_config: z.string(), signature: z.string() });

const Report = z.looseObject({
  gateway_attestation: z.unknown().optional(),
  model_attestations: z.array(z.unknown()).optional(),
  ohttp_key_config: z.string().optional(),
  ohttp_attestation: z.unknown().optional(),
});

const strip0x = (h: string) => (h.startsWith("0x") || h.startsWith("0X") ? h.slice(2) : h).toLowerCase();
const isHex = (h: string) => /^[0-9a-f]*$/.test(h) && h.length % 2 === 0;
const isKey = (h: string) => /^[0-9a-f]{64}$/.test(h);
/** DER SPKI prefix of a raw 32-byte Ed25519 public key (RFC 8410). */

class AttestationFailed extends Error {}
/** A declared `never` function, so TypeScript narrows after a call to it. */
function fail(why: string): never {
  throw new AttestationFailed(why);
}

/** Text or JSON-encoded text -> value. NEAR returns some fields as JSON strings. */
export function decodeJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** RTMR3 replayed from the imr-3 events, as NEAR's guide describes. Throws if an event's own digest disagrees. */
export function replayRtmr3(eventLog: unknown): Buffer {
  const events = decodeJson(eventLog);
  if (!Array.isArray(events)) fail("event log is missing");
  let rtmr = Buffer.alloc(48);
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    const ev = e as { imr?: unknown; event_type?: unknown; event?: unknown; event_payload?: unknown; digest?: unknown };
    if (ev.imr !== 3) continue;
    const type = Buffer.alloc(4);
    type.writeUInt32LE(Number(ev.event_type) >>> 0);
    const payload = typeof ev.event_payload === "string" && isHex(strip0x(ev.event_payload)) ? Buffer.from(strip0x(ev.event_payload), "hex") : fail("bad event payload");
    const digest = createHash("sha384")
      .update(Buffer.concat([type, Buffer.from(":"), Buffer.from(String(ev.event ?? ""), "utf8"), Buffer.from(":"), payload]))
      .digest();
    // NEAR's runtime events carry an empty digest (""): the replay computes it. A digest that IS given must match.
    if (typeof ev.digest === "string" && ev.digest !== "" && strip0x(ev.digest) !== digest.toString("hex")) fail("an event log digest does not match its event");
    rtmr = createHash("sha384").update(Buffer.concat([rtmr, digest])).digest();
  }
  return rtmr;
}

export function appCompose(info: unknown): string | null {
  const i = decodeJson(info) as { tcb_info?: unknown } | undefined;
  const tcb = decodeJson(i?.tcb_info) as { app_compose?: unknown } | undefined;
  return typeof tcb?.app_compose === "string" ? tcb.app_compose : null;
}

/**
 * Step 3's key binding on the VERIFIED report_data: the TLS fingerprint the quote binds next to the key, null when it
 * binds the key alone. Throws when it binds neither.
 */
export function boundTlsFingerprint(report: Attestation, reportData: Buffer, who: string): string | null {
  const key = Buffer.from(strip0x(report.signing_address), "hex");
  const fp = strip0x(report.tls_cert_fingerprint ?? "");
  const head = reportData.subarray(0, 32);
  if (isKey(fp) && head.equals(createHash("sha256").update(Buffer.concat([key, Buffer.from(fp, "hex")])).digest())) return fp;
  if (head.equals(key)) return null;
  fail(`the ${who} quote is not bound to its key`);
}

/** Step 1's fields of one attestation (`who` names it in reasons), before anything is fetched. Returns the quote bytes. */
export function checkReportFields(report: Attestation, nonceHex: string, who: string): Buffer {
  if (report.signing_algo !== "ed25519") fail(`the ${who} attestation is not ed25519`);
  if (strip0x(report.request_nonce) !== nonceHex) fail(`the ${who} nonce does not match`);
  if (!isKey(strip0x(report.signing_address))) fail(`the ${who} key is not a 32-byte ed25519 key`);
  const quoteHex = strip0x(report.intel_quote);
  if (!quoteHex || !isHex(quoteHex)) fail(`the ${who} quote is not hex`);
  return Buffer.from(quoteHex, "hex");
}

/**
 * Steps 3-7 on one attestation, against the fields of its VERIFIED quote. Throws AttestationFailed with our own reason.
 * Returns the app_compose that MRCONFIGID was checked against.
 */
export function checkQuoteBinding(
  report: Attestation & { nvidia_payload?: unknown },
  nonceHex: string,
  td: Pick<VerifiedTd, "reportData" | "tdAttributes" | "mrConfigId" | "rtmr3">,
  who: string,
  gpu: boolean,
): string {
  boundTlsFingerprint(report, td.reportData, who);
  if (td.reportData.subarray(32, 64).toString("hex") !== nonceHex) fail(`the ${who} quote is not bound to our nonce`);

  if ((td.tdAttributes[0]! & 1) !== 0) fail(`TDX debug mode is on (${who})`);

  const compose = appCompose(report.info) ?? fail(`no ${who} app_compose`);
  const expected = Buffer.concat([Buffer.from([1]), createHash("sha256").update(compose, "utf8").digest(), Buffer.alloc(15)]);
  if (!td.mrConfigId.equals(expected)) fail(`the ${who} MRCONFIGID does not match app_compose`);

  if (!replayRtmr3(report.event_log).equals(td.rtmr3)) fail(`the ${who} RTMR3 does not match the event log`);

  if (gpu) {
    const evidence = decodeJson(report.nvidia_payload) as { nonce?: unknown } | undefined;
    if (!evidence || typeof evidence !== "object") fail("no GPU evidence");
    if (typeof evidence.nonce !== "string" || strip0x(evidence.nonce) !== nonceHex) fail("GPU evidence does not carry our nonce");
  }

  return compose;
}

/** RFC 9458 key config, strictly: key id, KEM 0x0020 (X25519), a 32-byte key, a non-empty list of (KDF, AEAD), nothing after. */
export function isX25519KeyConfig(b: Buffer): boolean {
  if (b.length < 1 + 2 + 32 + 2 || b.readUInt16BE(1) !== 0x0020) return false;
  const suites = b.readUInt16BE(35);
  return suites > 0 && suites % 4 === 0 && b.length === 37 + suites;
}

/**
 * Step 8: an ohttp_attestation must be signed (Ed25519, over the decoded key_config) by `keyHex`, the key the quote was
 * just bound to, and its key_config must equal `keyConfig` (the ohttp_key_config served next to it). Returns the verified
 * key config (hex), or null when there is no attestation.
 */
export function checkOhttp(attestation: unknown, keyConfig: string | undefined, keyHex: string, who: string): string | null {
  if (attestation === undefined || attestation === null) return null;
  const a = OhttpAttestation.safeParse(attestation);
  if (!a.success) fail(`the ${who} OHTTP attestation has an unexpected shape`);
  if (a.data.signing_algo !== "ed25519") fail(`the ${who} OHTTP attestation is not ed25519`);
  if (strip0x(a.data.signing_key) !== keyHex) fail(`the ${who} OHTTP key config is not signed by the attested ${who} key`);
  const config = strip0x(a.data.key_config);
  if (keyConfig === undefined || strip0x(keyConfig) !== config) fail(`the ${who} OHTTP key config differs from the one it attests`);
  const sig = strip0x(a.data.signature);
  if (!isHex(config) || !/^[0-9a-f]{128}$/.test(sig)) fail(`the ${who} OHTTP attestation is not hex`);
  const bytes = Buffer.from(config, "hex");
  if (!isX25519KeyConfig(bytes)) fail(`the ${who} OHTTP key config is not an X25519 key config`);
  if (!verifyEd25519(keyHex, bytes, sig)) fail(`the ${who} OHTTP key config signature does not verify`);
  return config;
}

export interface AttestOptions {
  baseUrl: string;
  /** Intel collateral over Tor, with its cache (one per NearAttestations). */
  collateral: IntelCollateral;
  /** attestation.acceptedTcb from paws.security.json. */
  acceptedTcb: readonly TcbStatus[];
  /** attestation.pins from paws.security.json; undefined = nothing passes. */
  pins: AttestationPins | undefined;
  timeoutMs?: number;
  now?: () => number;
  /** For tests: a fixed nonce. */
  nonce?: Buffer;
}

/** The attestation report request: one ed25519 report for `model`, bound to `nonceHex`. */
export function reportUrl(baseUrl: string, model: string, nonceHex: string): string {
  const url = new URL(`${baseUrl.replace(/\/$/, "")}/attestation/report`);
  url.search = new URLSearchParams({ model, provider: "near", signing_algo: "ed25519", nonce: nonceHex, include_tls_fingerprint: "true" }).toString();
  return url.toString();
}

/** DCAP on one quote; a failure on cached collateral is retried once with fresh collateral from Intel. */
async function verifyWithCollateral(quote: Buffer, opts: AttestOptions, nowSecs: number): Promise<VerifiedTd> {
  const first = await opts.collateral.get(quote, nowSecs);
  try {
    return verifyQuote(quote, first.collateral, nowSecs, opts.acceptedTcb);
  } catch (e) {
    if (!(e instanceof DcapFailure) || !first.fromCache) throw e;
    const fresh = await opts.collateral.get(quote, nowSecs, true);
    return verifyQuote(quote, fresh.collateral, nowSecs, opts.acceptedTcb);
  }
}

/** Fetches and checks the model's report, gateway included. Never throws: a failure is { ok: false, detail }. */
export async function attestModel(tor: Pick<TorFetcher, "fetch">, model: string, opts: AttestOptions): Promise<AttestationResult> {
  const now = opts.now ?? Date.now;
  const nonce = (opts.nonce ?? randomBytes(32)).toString("hex");
  const result = (ok: boolean, detail: string, extra: Partial<AttestationResult> = {}): AttestationResult => ({
    ok,
    model,
    checkedAt: now(),
    modelKey: null,
    gatewayKey: null,
    gatewayTlsFingerprint: null,
    gatewayOhttpKeyConfig: null,
    modelOhttpKeyConfig: null,
    detail,
    transient: false,
    tcbStatus: null,
    advisoryIds: [],
    ...extra,
  });

  const pins = opts.pins;
  if (!pins) return result(false, "no attestation pins are configured (attestation.pins in paws.security.json)");

  let json: unknown;
  try {
    const res = await tor.fetch(reportUrl(opts.baseUrl, model, nonce), {
      method: "GET",
      headers: { accept: "application/json", "x-no-aliasing": "true" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 25_000),
    });
    if (!res.ok) return result(false, `attestation report request failed (HTTP ${res.status})`, { transient: res.status === 429 || res.status >= 500 });
    json = await res.json();
  } catch (e) {
    // Say why (Tor bootstrap, timeout, connection); the message comes from Tor / fetch, never from user data.
    const why = e instanceof Error ? `${e.name}: ${e.message}`.replace(/\s+/g, " ").slice(0, 160) : "error";
    return result(false, `attestation report could not be fetched (${why})`, { transient: true });
  }

  const parsed = Report.safeParse(json);
  if (!parsed.success) return result(false, "attestation report has an unexpected shape");
  const entries = parsed.data.model_attestations ?? [];
  if (!entries.length) return result(false, "no model attestation in the report");

  const statuses = new Set<string>();
  const advisories = new Set<string>();
  const gpus: number[] = [];
  const checkQuote = async (a: Attestation & { nvidia_payload?: unknown }, quote: Buffer, who: Role, gpu: boolean): Promise<VerifiedTd> => {
    let td: VerifiedTd;
    try {
      td = await verifyWithCollateral(quote, opts, Math.floor(now() / 1000));
    } catch (e) {
      if (e instanceof DcapFailure) fail(`the ${who} quote: ${e.message}`);
      throw e;
    }
    const compose = checkQuoteBinding(a, nonce, td, who, gpu);
    try {
      const softWarning = checkPins(who, td, decodeJson(a.event_log), compose, pins);
      if (softWarning) logger.warn(`[attest] ${softWarning}`);
    } catch (e) {
      if (e instanceof PinFailure) fail(e.message);
      throw e;
    }
    if (gpu) {
      try {
        gpus.push(checkGpus(decodeJson(a.nvidia_payload), nonce, pins.gpu, Math.floor(now() / 1000)));
      } catch (e) {
        if (e instanceof GpuFailure) fail(`model quote ${gpus.length}, ${e.message}`);
        throw e;
      }
    }
    statuses.add(td.tcbStatus);
    td.advisoryIds.forEach((x) => advisories.add(x));
    return td;
  };
  try {
    if (parsed.data.gateway_attestation === undefined) fail("no gateway attestation in the report");
    const g = Attestation.safeParse(parsed.data.gateway_attestation);
    if (!g.success) fail("the gateway attestation has an unexpected shape");
    const gatewayQuote = checkReportFields(g.data, nonce, "gateway");
    const gatewayKey = strip0x(g.data.signing_address);

    // Every model entry's fields, and one shared key, before any DCAP.
    const models: { report: ModelAttestation; quote: Buffer }[] = entries.map((entry) => {
      const r = ModelAttestation.safeParse(entry);
      if (!r.success) fail("a model attestation has an unexpected shape");
      const quote = checkReportFields(r.data, nonce, "model");
      if (strip0x(r.data.signing_public_key ?? "") !== strip0x(r.data.signing_address)) fail("a model's signing_public_key differs from its attested key");
      return { report: r.data, quote };
    });
    const modelKey = strip0x(models[0]!.report.signing_address);
    if (models.some((m) => strip0x(m.report.signing_address) !== modelKey)) fail("the model attestations carry different keys");

    const gatewayTlsFingerprint = boundTlsFingerprint(g.data, (await checkQuote(g.data, gatewayQuote, "gateway", false)).reportData, "gateway");
    for (const m of models) await checkQuote(m.report, m.quote, "model", true);

    const gatewayOhttpKeyConfig = checkOhttp(parsed.data.ohttp_attestation, parsed.data.ohttp_key_config, gatewayKey, "gateway");
    if (!gatewayOhttpKeyConfig) fail("the gateway carries no OHTTP attestation (every request is sent through OHTTP)");
    const modelConfigs = models.map((m) => checkOhttp(m.report.ohttp_attestation, m.report.ohttp_key_config, modelKey, "model"));
    const modelOhttpKeyConfig = modelConfigs[0] ?? null;
    if (modelConfigs.some((c) => (c === null) !== (modelOhttpKeyConfig === null))) fail("only some model attestations carry an OHTTP attestation");
    if (new Set(modelConfigs).size > 1) fail("the model attestations carry different OHTTP key configs");

    const tcbStatus = [...statuses].join(",");
    const adv = advisories.size ? [...advisories].join(",").slice(0, 60) : "none";
    return result(
      true,
      `DCAP ok: gateway + ${models.length} model quote(s), TCB ${tcbStatus}, advisories ${adv}, ohttp verified, gateway TLS key ${gatewayTlsFingerprint ? "bound" : "NOT bound"}, pinned, GPUs ${gpus.join("+")} verified; not checked: model workload, runtime config, GPU revocation and binding to the VM (TODO(security))`,
      { modelKey, gatewayKey, gatewayTlsFingerprint, gatewayOhttpKeyConfig, modelOhttpKeyConfig, tcbStatus, advisoryIds: [...advisories] },
    );
  } catch (e) {
    if (e instanceof CollateralUnavailable) return result(false, `Intel collateral unavailable: ${e.message}`, { transient: true });
    if (e instanceof AttestationFailed) return result(false, e.message);
    // The runtime's own error text (e.g. a missing crypto feature on an older Node): it names no key or value.
    return result(false, `attestation report could not be checked (${e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 140) : "unknown error"})`);
  }
}
