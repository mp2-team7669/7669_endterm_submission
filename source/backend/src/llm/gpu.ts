// @pipeline near-ai
/**
 * The GPU part of the attestation check (goal 261127-gpu-sig): NVIDIA's evidence in a model attestation's
 * `nvidia_payload`, verified locally. Pure, no I/O; Node's crypto only. The format and rules follow NVIDIA's reference
 * verifier (NVIDIA/nvtrust guest_tools/gpu_verifiers/local_gpu_verifier @ 78e7aa5).
 *
 * For each GPU (`evidence_list` entry):
 *   1. its nonce, and the nonce inside its SPDM GET_MEASUREMENTS request, are ours; its arch is accepted
 *   2. its certificate chain: each link is issued and signed by the next and within its validity period, and the last
 *      is NVIDIA's device root (pinned below)
 *   3. the SPDM report is signed (ECDSA P-384 / SHA-384) by the chain's leaf, over the request and the response up to
 *      the signature; the leaf's FWID extension equals the report's FWID
 *   4. the GPUs of one quote are distinct
 *   5. the driver and vBIOS versions and every measurement block equal the reviewed pins (attestation.pins.gpu)
 *
 * Proves: N distinct genuine NVIDIA GPUs signed measurement reports over our nonce after we chose it, with the pinned
 * firmware and driver. Not proven, TODO(security): that these GPUs are attached to the attested VM (the evidence is
 * outside the Intel quote, bound only by the nonce), confidential-computing mode as such (NVIDIA reads it through
 * NVML), revocation (OCSP), and NVIDIA's live reference values (RIMs, with their comparison rules).
 */
import { verify as cryptoVerify, X509Certificate } from "node:crypto";
import { z } from "zod";
import type { GpuPins } from "./pinSchema";

export class GpuFailure extends Error {}
const fail = (why: string): never => {
  throw new GpuFailure(why);
};

/** NVIDIA Device Identity CA (nvtrust certs/verifier_device_root.pem), SHA-256 10:2B:F6:59:…:16:7B:48. */
const NVIDIA_DEVICE_ROOT = new X509Certificate(`-----BEGIN CERTIFICATE-----
MIICCzCCAZCgAwIBAgIQLTZwscoQBBHB/sDoKgZbVDAKBggqhkjOPQQDAzA1MSIw
IAYDVQQDDBlOVklESUEgRGV2aWNlIElkZW50aXR5IENBMQ8wDQYDVQQKDAZOVklE
SUEwIBcNMjExMTA1MDAwMDAwWhgPOTk5OTEyMzEyMzU5NTlaMDUxIjAgBgNVBAMM
GU5WSURJQSBEZXZpY2UgSWRlbnRpdHkgQ0ExDzANBgNVBAoMBk5WSURJQTB2MBAG
ByqGSM49AgEGBSuBBAAiA2IABA5MFKM7+KViZljbQSlgfky/RRnEQScW9NDZF8SX
gAW96r6u/Ve8ZggtcYpPi2BS4VFu6KfEIrhN6FcHG7WP05W+oM+hxj7nyA1r1jkB
2Ry70YfThX3Ba1zOryOP+MJ9vaNjMGEwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8B
Af8EBAMCAQYwHQYDVR0OBBYEFFeF/4PyY8xlfWi3Olv0jUrL+0lfMB8GA1UdIwQY
MBaAFFeF/4PyY8xlfWi3Olv0jUrL+0lfMAoGCCqGSM49BAMDA2kAMGYCMQCPeFM3
TASsKQVaT+8S0sO9u97PVGCpE9d/I42IT7k3UUOLSR/qvJynVOD1vQKVXf0CMQC+
EY55WYoDBvs2wPAH1Gw4LbcwUN8QCff8bFmV4ZxjCRr4WXTLFHBKjbfneGSBWwA=
-----END CERTIFICATE-----`);

const Entry = z.looseObject({ arch: z.string(), certificate: z.string(), evidence: z.string(), nonce: z.string() });
const Payload = z.looseObject({ nonce: z.string(), arch: z.string(), evidence_list: z.array(Entry).min(1) });

/** SPDM 1.1 GET_MEASUREMENTS as NVIDIA's GPUs send it: version, code 0xE0, two params, a 32-byte nonce, a slot. */
const REQUEST_LENGTH = 37;
const SIGNATURE_LENGTH = 96; // P-384, r ‖ s
const OPAQUE = { driverVersion: 3, vbiosVersion: 6, fwid: 20 } as const;

/** What one GPU's SPDM report says, after it parsed. */
export interface GpuReport {
  requestNonce: string;
  /** Measurement index -> value (hex). */
  measurements: Record<string, string>;
  driverVersion: string;
  vbiosVersion: string;
  fwid: string;
  /** The signed bytes and the signature. */
  signed: Buffer;
  signature: Buffer;
}

/** Little-endian `n` bytes at `at`, or GpuFailure when they run past the end. */
const le = (b: Buffer, at: number, n: number) => (at >= 0 && at + n <= b.length ? b.readUIntLE(at, n) : fail("the report is truncated"));

/** Parses one SPDM request ‖ response (throws GpuFailure on anything out of shape). */
export function parseEvidence(ev: Buffer): GpuReport {
  if (ev.length < REQUEST_LENGTH + 8 + 32 + 2 + SIGNATURE_LENGTH || ev[1] !== 0xe0 || ev[REQUEST_LENGTH + 1] !== 0x60) fail("not an SPDM measurement report");
  const requestNonce = ev.subarray(4, 36).toString("hex");
  const r = REQUEST_LENGTH;
  const blocks = le(ev, r + 4, 1);
  const recordEnd = r + 8 + le(ev, r + 5, 3);
  if (recordEnd + 32 + 2 + SIGNATURE_LENGTH > ev.length) fail("the report's length does not add up");
  const measurements: Record<string, string> = {};
  let p = r + 8;
  for (let i = 0; i < blocks; i++) {
    if (p + 7 > recordEnd) fail("the measurement record is truncated");
    const index = le(ev, p, 1);
    const size = le(ev, p + 2, 2);
    const valueSize = le(ev, p + 5, 2);
    // DMTF measurement: specification 1, then type (1), size (2), value
    if (le(ev, p + 1, 1) !== 1 || size !== valueSize + 3 || p + 4 + size > recordEnd || String(index) in measurements) fail("a measurement block is malformed");
    measurements[String(index)] = ev.subarray(p + 7, p + 7 + valueSize).toString("hex");
    p += 4 + size;
  }
  if (p !== recordEnd) fail("the measurement record has trailing bytes");
  p += 32; // the responder's nonce
  const opaqueEnd = p + 2 + le(ev, p, 2);
  if (opaqueEnd + SIGNATURE_LENGTH !== ev.length) fail("the report's length does not add up");
  const opaque = new Map<number, Buffer>();
  for (p += 2; p < opaqueEnd; ) {
    const type = le(ev, p, 2);
    const size = le(ev, p + 2, 2);
    if (p + 4 + size > opaqueEnd) fail("the opaque data is truncated");
    opaque.set(type, ev.subarray(p + 4, p + 4 + size));
    p += 4 + size;
  }
  const field = (t: number) => opaque.get(t) ?? fail("the report has no driver version, vBIOS version or FWID");
  return {
    requestNonce,
    measurements,
    driverVersion: field(OPAQUE.driverVersion).toString("latin1").replace(/\0+$/, ""),
    vbiosVersion: vbiosVersion(field(OPAQUE.vbiosVersion)),
    fwid: field(OPAQUE.fwid).toString("hex"),
    signed: ev.subarray(0, ev.length - SIGNATURE_LENGTH),
    signature: ev.subarray(ev.length - SIGNATURE_LENGTH),
  };
}

/** NVIDIA's xx.xx.xx.xx.xx form (nvtrust utils.format_vbios_version): the bytes read little-endian, halves rotated. */
export function vbiosVersion(raw: Buffer): string {
  const v = Buffer.from(raw).reverse().toString("hex");
  const t = v.slice(v.length / 2) + v.slice(v.length / 2 - 2, v.length / 2);
  return (t.match(/../g) ?? []).join(".");
}

/** One DER element: its tag, and where its content starts and ends. */
function tlv(b: Buffer, at: number): { tag: number; start: number; end: number } {
  if (at + 2 > b.length) fail("a certificate is malformed");
  const tag = b.readUInt8(at);
  let len = b.readUInt8(at + 1);
  let start = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 3 || start + n > b.length) fail("a certificate is malformed");
    len = b.readUIntBE(at + 2, n);
    start += n;
  }
  if (start + len > b.length) fail("a certificate is malformed");
  return { tag, start, end: start + len };
}

/** TCG DICE FWID (2.23.133.5.4.1, or .1.1): on Hopper, the last 48 bytes of the extension's value (nvtrust extract_fwid). */
const FWID_OIDS = [Buffer.from("0606678105050401", "hex"), Buffer.from("060767810505040101", "hex")];
export function certificateFwid(cert: X509Certificate): string {
  const der = cert.raw;
  const tbs = tlv(der, tlv(der, 0).start);
  for (let p = tbs.start; p < tbs.end; ) {
    const el = tlv(der, p);
    if (el.tag === 0xa3) {
      const list = tlv(der, el.start);
      for (let q = list.start; q < list.end; ) {
        const ext = tlv(der, q);
        const oid = tlv(der, ext.start);
        if (FWID_OIDS.some((o) => o.equals(der.subarray(ext.start, oid.end)))) {
          let v = tlv(der, oid.end);
          if (v.tag === 0x01) v = tlv(der, v.end); // critical flag
          if (v.tag !== 0x04 || v.end - v.start < 48) fail("the leaf certificate's FWID is malformed");
          return der.subarray(v.end - 48, v.end).toString("hex");
        }
        q = ext.end;
      }
    }
    p = el.end;
  }
  return fail("the leaf certificate has no FWID");
}

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** Steps 2-3 for one GPU: the chain to NVIDIA's root, then the report's signature by its leaf. */
function checkChainAndSignature(certificateB64: string, report: GpuReport, nowSec: number): X509Certificate {
  const pems = Buffer.from(certificateB64, "base64").toString("utf8").match(PEM) ?? [];
  let certs: X509Certificate[];
  try {
    certs = pems.map((p) => new X509Certificate(p));
  } catch {
    return fail("its certificate chain does not parse");
  }
  if (certs.length < 2) fail("its certificate chain is too short");
  const now = nowSec * 1000;
  for (const [i, c] of certs.entries()) {
    // validFrom / validTo (strings), not validFromDate / validToDate: those Date getters need a newer Node than the phone's 18.
    if (Date.parse(c.validFrom) > now || Date.parse(c.validTo) < now) fail("a certificate in its chain is outside its validity period");
    const issuer = certs[i + 1];
    if (issuer && !(issuer.ca && c.checkIssued(issuer) && c.verify(issuer.publicKey))) fail("its certificate chain is broken");
  }
  if (!certs.at(-1)!.raw.equals(NVIDIA_DEVICE_ROOT.raw)) fail("its certificate chain does not end at NVIDIA's device root");
  const leaf = certs[0]!;
  if (!cryptoVerify("sha384", report.signed, { key: leaf.publicKey, dsaEncoding: "ieee-p1363" }, report.signature)) fail("its measurement report is not signed by its certificate");
  if (certificateFwid(leaf) !== report.fwid) fail("its certificate's FWID differs from its report's");
  return leaf;
}

/**
 * Step 5: the reviewed values. The pinned indices are those NVIDIA's RIMs mark active (RIM index + 1 = SPDM index);
 * each must be reported with a pinned value. Indices the RIMs leave inactive are not measured, as in NVIDIA's verifier.
 */
function checkGpuPins(report: GpuReport, pins: GpuPins): void {
  if (!pins.driverVersion.includes(report.driverVersion)) fail("its driver version is not pinned");
  if (!pins.vbiosVersion.includes(report.vbiosVersion)) fail("its vBIOS version is not pinned");
  for (const [i, accepted] of Object.entries(pins.measurements)) {
    const value = report.measurements[i];
    if (value === undefined || !accepted.includes(value)) fail(`its measurement ${i} is not pinned`);
  }
}

/**
 * The GPU check for one model quote. `payload` is the decoded nvidia_payload. Returns the number of GPUs verified;
 * throws GpuFailure naming the GPU and the step (never a value).
 */
export function checkGpus(payload: unknown, nonceHex: string, pins: GpuPins, nowSec: number): number {
  const p = Payload.safeParse(payload);
  if (!p.success) return fail("the GPU evidence is missing or malformed");
  if (p.data.nonce.toLowerCase() !== nonceHex) fail("the GPU evidence does not carry our nonce");
  if (!pins.arch.includes(p.data.arch)) fail(`the GPU architecture ${p.data.arch.slice(0, 16)} is not accepted`);
  const leaves = new Set<string>();
  p.data.evidence_list.forEach((e, i) => {
    try {
      if (e.nonce.toLowerCase() !== nonceHex) fail("its nonce is not ours");
      if (!pins.arch.includes(e.arch)) fail(`its architecture ${e.arch.slice(0, 16)} is not accepted`);
      const report = parseEvidence(Buffer.from(e.evidence, "base64"));
      if (report.requestNonce !== nonceHex) fail("its measurement request does not carry our nonce");
      const leaf = checkChainAndSignature(e.certificate, report, nowSec);
      if (leaves.has(leaf.fingerprint256)) fail("it appears twice in one quote");
      leaves.add(leaf.fingerprint256);
      checkGpuPins(report, pins);
    } catch (err) {
      if (err instanceof GpuFailure) fail(`GPU ${i}: ${err.message}`);
      throw err;
    }
  });
  return p.data.evidence_list.length;
}

/** What each GPU's report says, for review (`pnpm harness attest pins`); no checks. */
export function observeGpus(payload: unknown): { arch: string; report: GpuReport }[] {
  const p = Payload.safeParse(payload);
  if (!p.success) return fail("the GPU evidence is missing or malformed");
  return p.data.evidence_list.map((e) => ({ arch: e.arch, report: parseEvidence(Buffer.from(e.evidence, "base64")) }));
}
