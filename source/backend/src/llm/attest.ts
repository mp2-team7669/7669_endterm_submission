/**
 * Startup attestation check for a NEAR AI Cloud model (docs/tasks/harness-pipeline.md WP4 notes).
 * Node only (node:crypto for SHA-384). Fetched through Tor like every other NEAR request.
 *
 * Follows NEAR's verification guide (docs.near.ai/cloud/verification, "model attestations"):
 *
 *   GET /v1/attestation/report?model=<id>&provider=near&signing_algo=ecdsa&nonce=<32 random bytes hex>
 *   header x-no-aliasing: true (keep the canonical model id)
 *
 * For every ecdsa model report, checked here:
 *   1. request_nonce equals our nonce (freshness)
 *   2. signing_address is a 20-byte address
 *   3. intel_quote parses as a TDX quote (v4 or v5, TEE type TDX)
 *   4. the quote's report_data = signing_address (zero-padded to 32 bytes) || our nonce,
 *      so the signer key and the nonce are bound into the hardware quote
 *   5. TDX debug mode is off (td_attributes bit 0)
 *   6. MRCONFIGID = 01 || SHA-256(app_compose) || 15 zero bytes, when app_compose is present
 *   7. RTMR3 replays from the event log (imr 3 events)
 *   8. nvidia_payload is present and carries our nonce
 *
 * TODO(security): full verification, PLACEHOLDER(attestation-full). Not done yet:
 *   - the Intel DCAP signature chain of intel_quote and its TCB status (needs a DCAP verifier such as
 *     @phala/dcap-qvl and Intel/Phala PCCS collateral). Without it a forged quote with the right
 *     fields would pass checks 3-7.
 *   - NVIDIA NRAS GPU attestation (POST nvidia_payload to nras.attestation.nvidia.com, check the JWT's
 *     x-nvidia-overall-att-result), and the GPU evidence itself.
 *   - comparing app_compose / measurements against a pinned, reviewed image.
 *   - the gateway attestation and its TLS binding, and per-response signatures
 *     (GET /v1/signature/{chat_id}, EIP-191 signer = attested signing_address).
 * Until then this proves freshness and internal consistency, not authenticity.
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { TorFetcher } from "./tor";

export interface AttestationResult {
  ok: boolean;
  model: string;
  checkedAt: number;
  /** The attested signing addresses (lower case), for per-response signature checks later. */
  signingAddresses: string[];
  /** Short reason, our words only (never the report's text). */
  detail: string;
  /** The report could not be fetched (network, 5xx, 429): worth retrying, not evidence of a bad model. */
  transient: boolean;
}

const ModelReport = z.looseObject({
  signing_address: z.string(),
  signing_algo: z.string().optional(),
  request_nonce: z.string(),
  intel_quote: z.string(),
  event_log: z.unknown().optional(),
  nvidia_payload: z.unknown().optional(),
  info: z.unknown().optional(),
});
type ModelReport = z.infer<typeof ModelReport>;

const Report = z.looseObject({ model_attestations: z.array(z.unknown()).optional() });

const strip0x = (h: string) => (h.startsWith("0x") || h.startsWith("0X") ? h.slice(2) : h).toLowerCase();
const isHex = (h: string) => /^[0-9a-f]*$/.test(h) && h.length % 2 === 0;

class AttestationFailed extends Error {}
const fail = (why: string): never => {
  throw new AttestationFailed(why);
};

/** TD report body offsets (Intel TDX DCAP quote spec), relative to the start of the body. */
const TD = { tdAttributes: 120, mrConfigId: 184, rtmr3: 472, reportData: 520, end: 584 } as const;

/** The TD report body of a TDX quote (v4: right after the 48-byte header; v5: after type + size). */
export function tdReportBody(quote: Buffer): Buffer {
  if (quote.length < 48 + TD.end) fail("quote too short");
  const version = quote.readUInt16LE(0);
  const teeType = quote.readUInt32LE(4);
  if (teeType !== 0x81) fail("quote is not a TDX quote");
  const start = version === 4 ? 48 : version === 5 ? 48 + 6 : fail(`unsupported quote version ${version}`);
  if (quote.length < start + TD.end) fail("quote too short");
  return quote.subarray(start, start + TD.end);
}

/** Text or JSON-encoded text -> value. NEAR returns some fields as JSON strings. */
function decodeJson(v: unknown): unknown {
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
  for (const e of events as unknown[]) {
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

function appCompose(info: unknown): string | null {
  const i = decodeJson(info) as { tcb_info?: unknown } | undefined;
  const tcb = decodeJson(i?.tcb_info) as { app_compose?: unknown } | undefined;
  return typeof tcb?.app_compose === "string" ? tcb.app_compose : null;
}

/** Checks 1-8 on one model report. Throws AttestationFailed with our own short reason. */
export function checkModelReport(report: ModelReport, nonceHex: string): string {
  if (strip0x(report.request_nonce) !== nonceHex) fail("nonce does not match");
  const signer = strip0x(report.signing_address);
  if (!/^[0-9a-f]{40}$/.test(signer)) fail("signing address is not an ecdsa address");

  const quoteHex = strip0x(report.intel_quote);
  if (!isHex(quoteHex)) fail("quote is not hex");
  const body = tdReportBody(Buffer.from(quoteHex, "hex"));

  const reportData = body.subarray(TD.reportData, TD.reportData + 64);
  const expectedFirst = Buffer.concat([Buffer.from(signer, "hex"), Buffer.alloc(12)]);
  if (!reportData.subarray(0, 32).equals(expectedFirst)) fail("quote is not bound to the signing address");
  if (reportData.subarray(32).toString("hex") !== nonceHex) fail("quote is not bound to our nonce");

  if ((body[TD.tdAttributes]! & 1) !== 0) fail("TDX debug mode is on");

  const compose = appCompose(report.info);
  let configChecked = false;
  if (compose !== null) {
    const expected = Buffer.concat([Buffer.from([1]), createHash("sha256").update(compose, "utf8").digest(), Buffer.alloc(15)]);
    if (!body.subarray(TD.mrConfigId, TD.mrConfigId + 48).equals(expected)) fail("MRCONFIGID does not match app_compose");
    configChecked = true;
  }

  if (!replayRtmr3(report.event_log).equals(body.subarray(TD.rtmr3, TD.rtmr3 + 48))) fail("RTMR3 does not match the event log");

  const gpu = decodeJson(report.nvidia_payload) as { nonce?: unknown } | undefined;
  if (!gpu || typeof gpu !== "object") fail("no GPU evidence");
  if (typeof gpu!.nonce !== "string" || strip0x(gpu!.nonce) !== nonceHex) fail("GPU evidence does not carry our nonce");

  return configChecked ? "ok" : "ok (no app_compose to check MRCONFIGID)";
}

export interface AttestOptions {
  baseUrl: string;
  timeoutMs?: number;
  now?: () => number;
  /** For tests: a fixed nonce. */
  nonce?: Buffer;
}

/** Fetches and checks the model's report. Never throws: a failure is { ok: false, detail }. */
export async function attestModel(tor: Pick<TorFetcher, "fetch">, model: string, opts: AttestOptions): Promise<AttestationResult> {
  const now = opts.now ?? Date.now;
  const nonce = (opts.nonce ?? randomBytes(32)).toString("hex");
  const result = (ok: boolean, detail: string, signingAddresses: string[] = [], transient = false): AttestationResult => ({
    ok,
    model,
    checkedAt: now(),
    signingAddresses,
    detail,
    transient,
  });

  const url = new URL(`${opts.baseUrl.replace(/\/$/, "")}/attestation/report`);
  url.search = new URLSearchParams({ model, provider: "near", signing_algo: "ecdsa", nonce, include_tls_fingerprint: "false" }).toString();
  let json: unknown;
  try {
    const res = await tor.fetch(url.toString(), {
      method: "GET",
      headers: { accept: "application/json", "x-no-aliasing": "true" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    if (!res.ok) return result(false, `attestation report request failed (HTTP ${res.status})`, [], res.status === 429 || res.status >= 500);
    json = await res.json();
  } catch (e) {
    return result(false, `attestation report could not be fetched (${e instanceof Error ? e.name : "error"})`, [], true);
  }

  const parsed = Report.safeParse(json);
  if (!parsed.success) return result(false, "attestation report has an unexpected shape");
  const reports = (parsed.data.model_attestations ?? [])
    .map((r) => ModelReport.safeParse(r))
    .filter((r) => r.success)
    .map((r) => r.data)
    .filter((r) => (r.signing_algo ?? "ecdsa") === "ecdsa");
  if (!reports.length) return result(false, "no ecdsa model attestation in the report");

  const signers: string[] = [];
  let detail = "ok";
  try {
    for (const r of reports) {
      const d = checkModelReport(r, nonce);
      if (d !== "ok") detail = d;
      signers.push(strip0x(r.signing_address));
    }
  } catch (e) {
    if (e instanceof AttestationFailed) return result(false, e.message);
    return result(false, "attestation report could not be checked");
  }
  return result(true, `${detail}; DCAP signature and NVIDIA GPU verification not done (TODO(security))`, [...new Set(signers)].map((s) => `0x${s}`));
}
