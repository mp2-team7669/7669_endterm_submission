// @pipeline near-ai
/**
 * Intel DCAP verification of a TDX quote, in the sidecar. @phala/dcap-qvl checks the chain offline (our Intel root ->
 * PCK CA -> PCK certificate -> QE report -> quote, plus CRLs, QE identity and TCB info); this file decides what it is
 * fed: OUR copy of Intel's root, collateral from Intel only over Tor (docs/decisions/attestation-intel-collateral.md),
 * and a TCB status from `attestation.acceptedTcb`. The library's own fetchers are never called (they bypass Tor).
 *
 * CollateralUnavailable: Intel unreachable or answered badly (transient, nothing sent).
 * DcapFailure: the quote or its collateral does not verify (not transient, nothing sent, no fallback model).
 */
import { intel, Quote, QuoteVerifier, utils, type Collateral, type TcbStatus, type TDReport10 } from "@phala/dcap-qvl";
import { z } from "zod";
import type { TorFetcher } from "./tor";

/**
 * Intel SGX Root CA (DER, base64), the only trust anchor. Fetched from
 * https://certificates.trustedservices.intel.com/Intel_SGX_Provisioning_Certification_RootCA.cer on 2026-11-25;
 * SHA-256 44a0196b2b99f889b8e149e95b807a350e7424964399e885a7cbb8ccfab674d3 (checked in tests/unit/harness/dcap.test.ts).
 * Valid 2018-05-21 to 2049-12-31.
 */
export const INTEL_ROOT_CA_DER = Buffer.from(
  "MIICjzCCAjSgAwIBAgIUImUM1lqdNInzg7SVUr9QGzknBqwwCgYIKoZIzj0EAwIwaDEaMBgGA1UEAwwRSW50ZWwgU0dYIFJvb3Qg" +
    "Q0ExGjAYBgNVBAoMEUludGVsIENvcnBvcmF0aW9uMRQwEgYDVQQHDAtTYW50YSBDbGFyYTELMAkGA1UECAwCQ0ExCzAJBgNVBAYT" +
    "AlVTMB4XDTE4MDUyMTEwNDUxMFoXDTQ5MTIzMTIzNTk1OVowaDEaMBgGA1UEAwwRSW50ZWwgU0dYIFJvb3QgQ0ExGjAYBgNVBAoM" +
    "EUludGVsIENvcnBvcmF0aW9uMRQwEgYDVQQHDAtTYW50YSBDbGFyYTELMAkGA1UECAwCQ0ExCzAJBgNVBAYTAlVTMFkwEwYHKoZI" +
    "zj0CAQYIKoZIzj0DAQcDQgAEC6nEwMDIYZOj/iPWsCzaEKi71OiOSLRFhWGjbnBVJfVnkY4u3IjkDYYL0MxO4mqsyYjlBalTVYxF" +
    "P2sJBK5zlKOBuzCBuDAfBgNVHSMEGDAWgBQiZQzWWp00ifODtJVSv1AbOScGrDBSBgNVHR8ESzBJMEegRaBDhkFodHRwczovL2Nl" +
    "cnRpZmljYXRlcy50cnVzdGVkc2VydmljZXMuaW50ZWwuY29tL0ludGVsU0dYUm9vdENBLmRlcjAdBgNVHQ4EFgQUImUM1lqdNInz" +
    "g7SVUr9QGzknBqwwDgYDVR0PAQH/BAQDAgEGMBIGA1UdEwEB/wQIMAYBAf8CAQEwCgYIKoZIzj0EAwIDSQAwRgIhAOW/5QkR+S9C" +
    "iSDcNoowLuPRLsWGf/Yi7GSX94BgwTwgAiEA4J0lrHoMs+Xo5o/sX6O9QWxHRAvZUGOdRQ7cvqRXaqI=",
  "base64",
);

/** The only hosts collateral may come from, including a CRL URL read from a certificate. */
export const INTEL_HOSTS: ReadonlySet<string> = new Set(["api.trustedservices.intel.com", "certificates.trustedservices.intel.com"]);
const PCS = "https://api.trustedservices.intel.com";

export class CollateralUnavailable extends Error {}
export class DcapFailure extends Error {}

/** The library's messages are fixed text with some hex: keep them short and printable. */
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/[^\w .,:()/-]/g, "").slice(0, 120);

/** What the binding checks read, taken from the VERIFIED quote, plus the TCB verdict. */
export interface VerifiedTd {
  tcbStatus: TcbStatus;
  advisoryIds: string[];
  reportData: Buffer;
  tdAttributes: Buffer;
  mrConfigId: Buffer;
  mrTd: Buffer;
  rtmr0: Buffer;
  rtmr1: Buffer;
  rtmr2: Buffer;
  rtmr3: Buffer;
}

const verifier = QuoteVerifier.newWithRootCa(INTEL_ROOT_CA_DER);

/** Offline: chain to our root, signatures, CRLs, QE identity, TCB status in `acceptedTcb`. Throws DcapFailure. */
export function verifyQuote(quote: Uint8Array, collateral: Collateral, nowSecs: number, acceptedTcb: readonly TcbStatus[]): VerifiedTd {
  let verified;
  try {
    verified = verifier.verify(quote, collateral, nowSecs);
  } catch (e) {
    throw new DcapFailure(`DCAP verification failed: ${short(e)}`);
  }
  const advisories = verified.advisory_ids.length ? ` (advisories ${verified.advisory_ids.join(", ").slice(0, 80)})` : "";
  if (!acceptedTcb.includes(verified.status)) throw new DcapFailure(`TCB status ${verified.status} is not accepted${advisories}`);
  const td: TDReport10 | null = verified.report.asTd10() ?? verified.report.asTd15()?.base ?? null;
  if (!td) throw new DcapFailure("the quote is not a TDX quote");
  return {
    tcbStatus: verified.status,
    advisoryIds: [...verified.advisory_ids],
    reportData: Buffer.from(td.reportData),
    tdAttributes: Buffer.from(td.tdAttributes),
    mrConfigId: Buffer.from(td.mrConfigId),
    mrTd: Buffer.from(td.mrTd),
    rtmr0: Buffer.from(td.rtMr0),
    rtmr1: Buffer.from(td.rtMr1),
    rtmr2: Buffer.from(td.rtMr2),
    rtmr3: Buffer.from(td.rtMr3),
  };
}

/** The exact bytes of a top-level object member of Intel's JSON (its signature covers those bytes, not a re-serialisation). */
export function rawObjectMember(body: string, key: string): string {
  const marker = `"${key}":`;
  let i = body.indexOf(marker);
  if (i < 0) throw new CollateralUnavailable(`Intel's response has no ${key}`);
  i += marker.length;
  while (body[i] === " " || body[i] === "\n" || body[i] === "\r" || body[i] === "\t") i++;
  let depth = 0;
  let inString = false;
  for (let j = i; j < body.length; j++) {
    const c = body[j];
    if (inString) {
      if (c === "\\") j++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return body.slice(i, j + 1);
    if (depth === 0) break; // the member is not an object
  }
  throw new CollateralUnavailable(`Intel's ${key} is not a JSON object`);
}

export interface CollateralResult {
  collateral: Collateral;
  fromCache: boolean;
}

/**
 * Intel collateral for a quote, fetched over Tor and cached in memory per FMSPC + CA until the earlier `nextUpdate` of
 * the TCB info and QE identity. Never on disk. `fresh` skips the cache (used once after a cached copy fails, which
 * also covers a CRL that expired before the TCB info did).
 */
export class IntelCollateral {
  private readonly cache = new Map<string, { collateral: Collateral; expiresAt: number }>();

  constructor(
    private readonly tor: Pick<TorFetcher, "fetch" | "freshCircuit">,
    private readonly timeoutMs = 45_000,
  ) {}

  async get(quote: Uint8Array, nowSecs: number, fresh = false): Promise<CollateralResult> {
    let fmspc: string;
    let ca: string;
    try {
      const q = Quote.parse(quote);
      fmspc = Buffer.from(intel.getFmspc(q)).toString("hex").toUpperCase();
      ca = intel.getCa(q);
    } catch (e) {
      throw new DcapFailure(`the quote's PCK certificate could not be read: ${short(e)}`);
    }
    if (!/^[0-9A-F]{12}$/.test(fmspc) || (ca !== "processor" && ca !== "platform")) throw new DcapFailure("the quote's PCK certificate has an unexpected FMSPC or CA");
    const key = `${fmspc}:${ca}`;
    const hit = this.cache.get(key);
    if (!fresh && hit && nowSecs < hit.expiresAt) return { collateral: hit.collateral, fromCache: true };

    const pckCrlRes = await this.getIntel(`${PCS}/sgx/certification/v4/pckcrl?ca=${ca}&encoding=der`);
    const tcbRes = await this.getIntel(`${PCS}/tdx/certification/v4/tcb?fmspc=${fmspc}`);
    const qeRes = await this.getIntel(`${PCS}/tdx/certification/v4/qe/identity?update=standard`);
    const pckCrl = Buffer.from(await pckCrlRes.arrayBuffer());
    const tcb = signedJson(await tcbRes.text(), "tcbInfo");
    const qe = signedJson(await qeRes.text(), "enclaveIdentity");
    const qeChain = header(qeRes, "SGX-Enclave-Identity-Issuer-Chain");

    let rootCrlUrl: string | null;
    try {
      const certs = utils.extractCerts(Buffer.from(qeChain));
      rootCrlUrl = certs.length ? utils.extractCrlUrl(certs[certs.length - 1]!) : null;
    } catch (e) {
      throw new CollateralUnavailable(`Intel's QE identity chain could not be read: ${short(e)}`);
    }
    if (!rootCrlUrl) throw new CollateralUnavailable("Intel's QE identity chain has no root CA CRL address");
    const rootCrl = Buffer.from(await (await this.getIntel(rootCrlUrl)).arrayBuffer());

    const collateral: Collateral = {
      pck_crl_issuer_chain: header(pckCrlRes, "SGX-PCK-CRL-Issuer-Chain"),
      root_ca_crl: Array.from(rootCrl),
      pck_crl: Array.from(pckCrl),
      tcb_info_issuer_chain: header(tcbRes, "TCB-Info-Issuer-Chain", "SGX-TCB-Info-Issuer-Chain"),
      tcb_info: tcb.raw,
      tcb_info_signature: Array.from(Buffer.from(tcb.signatureHex, "hex")),
      qe_identity_issuer_chain: qeChain,
      qe_identity: qe.raw,
      qe_identity_signature: Array.from(Buffer.from(qe.signatureHex, "hex")),
    };
    const expiresAt = Math.min(Date.parse(tcb.nextUpdate), Date.parse(qe.nextUpdate)) / 1000;
    if (Number.isFinite(expiresAt)) this.cache.set(key, { collateral, expiresAt });
    return { collateral, fromCache: false };
  }

  private async getIntel(url: string): Promise<Response> {
    const host = assertIntelUrl(url);
    const get = () => this.tor.fetch(url, { method: "GET", signal: AbortSignal.timeout(this.timeoutMs) });
    let res: Response;
    try {
      res = await get();
    } catch {
      // A failing Tor exit tends to keep failing on its circuit (tor-js docs): one retry on a fresh circuit.
      this.tor.freshCircuit();
      try {
        res = await get();
      } catch (e) {
        throw new CollateralUnavailable(`Intel could not be reached over Tor (${e instanceof Error ? e.name : "error"}: ${short(e)})`);
      }
    }
    if (!res.ok) throw new CollateralUnavailable(`Intel answered HTTP ${res.status} for ${host}`);
    return res;
  }
}

/** https, no credentials or port, host on INTEL_HOSTS; else DcapFailure. Returns the host. */
export function assertIntelUrl(url: string): string {
  const u = URL.canParse(url) ? new URL(url) : null;
  if (!u || u.protocol !== "https:" || u.username || u.password || u.port || !INTEL_HOSTS.has(u.hostname)) {
    throw new DcapFailure(`collateral host not allowed: ${(u?.host ?? "invalid url").slice(0, 60)}`);
  }
  return u.hostname;
}

function header(res: Response, ...names: string[]): string {
  for (const n of names) {
    const v = res.headers.get(n);
    if (v) {
      try {
        return decodeURIComponent(v);
      } catch {
        break;
      }
    }
  }
  throw new CollateralUnavailable(`Intel's response has no ${names[0]} header`);
}

const SignedMember = z.looseObject({ nextUpdate: z.string() });
const HexSignature = z.string().regex(/^[0-9a-fA-F]+$/);

/** Intel's `{ <key>: {...}, signature }` body: the member's exact bytes, its signature, and its nextUpdate. */
function signedJson(body: string, key: "tcbInfo" | "enclaveIdentity"): { raw: string; signatureHex: string; nextUpdate: string } {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new CollateralUnavailable(`Intel's ${key} response is not JSON`);
  }
  const top = z.record(z.string(), z.unknown()).safeParse(json);
  if (!top.success) throw new CollateralUnavailable(`Intel's ${key} response has an unexpected shape`);
  const member = SignedMember.safeParse(top.data[key]);
  const signature = HexSignature.safeParse(top.data.signature);
  if (!member.success || !signature.success) throw new CollateralUnavailable(`Intel's ${key} response has an unexpected shape`);
  const raw = rawObjectMember(body, key);
  // the raw bytes must be the same object JSON.parse saw (guards against a stray earlier "key": in the text);
  // compared with the untouched parse, since zod's output may reorder keys
  if (JSON.stringify(JSON.parse(raw)) !== JSON.stringify(top.data[key])) throw new CollateralUnavailable(`Intel's ${key} could not be isolated`);
  return { raw, signatureHex: signature.data, nextUpdate: member.data.nextUpdate };
}
