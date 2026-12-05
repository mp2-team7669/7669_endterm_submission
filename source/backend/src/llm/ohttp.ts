// @pipeline near-ai
/**
 * Oblivious HTTP client (RFC 9458) to NEAR AI Cloud's gateway, on its attested key config. Pure crypto and encoding.
 *
 * - HPKE (RFC 9180) base mode, single shot: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM.
 * - The inner message is Binary HTTP (RFC 9292), known-length.
 * Checked byte for byte against RFC 9458 Appendix A (tests/unit/harness/ohttp.test.ts).
 *
 * Protects against attackers without genuine TEE hardware between us and the gateway: until the gateway's
 * measurements are pinned, a front running its own TDX VM can substitute the whole report. TODO(security).
 */
import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";
import { x25519 } from "@noble/curves/ed25519";

const KEM = 0x0020; // DHKEM(X25519, HKDF-SHA256)
const KDF = 0x0001; // HKDF-SHA256
const AEAD = 0x0001; // AES-128-GCM
const NK = 16;
const NN = 12;
const NH = 32;
const TAG = 16;

export class OhttpFailure extends Error {}

const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const ascii = (s: string) => Buffer.from(s, "latin1");
const EMPTY = Buffer.alloc(0);

const extract = (salt: Uint8Array, ikm: Uint8Array) => createHmac("sha256", salt).update(ikm).digest();
function expand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  const blocks: Buffer[] = [];
  let t = EMPTY;
  for (let i = 1; blocks.length * NH < length; i++) {
    t = createHmac("sha256", prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
    blocks.push(t);
  }
  return Buffer.concat(blocks).subarray(0, length);
}
const labeledExtract = (suite: Buffer, salt: Uint8Array, label: string, ikm: Uint8Array) =>
  extract(salt, Buffer.concat([ascii("HPKE-v1"), suite, ascii(label), ikm]));
const labeledExpand = (suite: Buffer, prk: Uint8Array, label: string, info: Uint8Array, length: number) =>
  expand(prk, Buffer.concat([u16(length), ascii("HPKE-v1"), suite, ascii(label), info]), length);

function seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Buffer {
  const c = createCipheriv("aes-128-gcm", key, nonce);
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}
function open(key: Uint8Array, nonce: Uint8Array, ct: Uint8Array): Buffer {
  const d = createDecipheriv("aes-128-gcm", key, nonce);
  d.setAuthTag(ct.subarray(ct.length - TAG));
  try {
    return Buffer.concat([d.update(ct.subarray(0, ct.length - TAG)), d.final()]);
  } catch {
    throw new OhttpFailure("the encapsulated response failed decryption");
  }
}

/** Key id and X25519 public key from an RFC 9458 key config that offers HKDF-SHA256 + AES-128-GCM. */
function parseKeyConfig(hex: string): { keyId: number; publicKey: Buffer } {
  const b = /^(?:[0-9a-f]{2})+$/.test(hex) ? Buffer.from(hex, "hex") : EMPTY;
  if (b.length < 37 || b.readUInt16BE(1) !== KEM) throw new OhttpFailure("the key config is not an X25519 key config");
  const suitesLen = b.readUInt16BE(35);
  if (suitesLen === 0 || suitesLen % 4 !== 0 || b.length !== 37 + suitesLen) throw new OhttpFailure("the key config is malformed");
  for (let i = 37; i < b.length; i += 4) {
    if (b.readUInt16BE(i) === KDF && b.readUInt16BE(i + 2) === AEAD) return { keyId: b[0]!, publicKey: b.subarray(3, 35) };
  }
  throw new OhttpFailure("the key config does not offer HKDF-SHA256 with AES-128-GCM");
}

export interface Encapsulated {
  /** The `message/ohttp-req` body. */
  body: Buffer;
  /** Decrypts the `message/ohttp-res` body for this request; throws OhttpFailure on anything else. */
  open(encResponse: Uint8Array): Buffer;
}

/**
 * Encrypts `request` (Binary HTTP) to the key config, with a fresh ephemeral key: call it once per send.
 * `ephemeralSecret` is for the RFC test vector only (reusing one reuses an AES-GCM nonce).
 */
export function encapsulate(keyConfigHex: string, request: Uint8Array, ephemeralSecret: Uint8Array = x25519.utils.randomPrivateKey()): Encapsulated {
  const { keyId, publicKey } = parseKeyConfig(keyConfigHex);
  const hdr = Buffer.concat([Buffer.from([keyId]), u16(KEM), u16(KDF), u16(AEAD)]);
  const kemSuite = Buffer.concat([ascii("KEM"), u16(KEM)]);
  const hpkeSuite = Buffer.concat([ascii("HPKE"), u16(KEM), u16(KDF), u16(AEAD)]);

  // DHKEM Encap (RFC 9180 §4.1)
  const enc = Buffer.from(x25519.getPublicKey(ephemeralSecret));
  let dh: Uint8Array;
  try {
    dh = x25519.getSharedSecret(ephemeralSecret, publicKey);
  } catch {
    throw new OhttpFailure("the key config's public key is not usable");
  }
  const eaePrk = labeledExtract(kemSuite, EMPTY, "eae_prk", dh);
  const sharedSecret = labeledExpand(kemSuite, eaePrk, "shared_secret", Buffer.concat([enc, publicKey]), NH);

  // Key schedule, base mode (§5.1); OHTTP's info (RFC 9458 §4.3)
  const info = Buffer.concat([ascii("message/bhttp request"), Buffer.from([0]), hdr]);
  const context = Buffer.concat([
    Buffer.from([0]),
    labeledExtract(hpkeSuite, EMPTY, "psk_id_hash", EMPTY),
    labeledExtract(hpkeSuite, EMPTY, "info_hash", info),
  ]);
  const secret = labeledExtract(hpkeSuite, sharedSecret, "secret", EMPTY);
  const key = labeledExpand(hpkeSuite, secret, "key", context, NK);
  const baseNonce = labeledExpand(hpkeSuite, secret, "base_nonce", context, NN);
  const exporterSecret = labeledExpand(hpkeSuite, secret, "exp", context, NH);

  return {
    body: Buffer.concat([hdr, enc, seal(key, baseNonce, request)]),
    open(encResponse) {
      // RFC 9458 §4.4
      const nonceLen = Math.max(NN, NK);
      if (encResponse.length < nonceLen + TAG) throw new OhttpFailure("the encapsulated response is too short");
      const responseSecret = labeledExpand(hpkeSuite, exporterSecret, "sec", ascii("message/bhttp response"), nonceLen);
      const prk = extract(Buffer.concat([enc, encResponse.subarray(0, nonceLen)]), responseSecret);
      return open(expand(prk, ascii("key"), NK), expand(prk, ascii("nonce"), NN), encResponse.subarray(nonceLen));
    },
  };
}

// ── Binary HTTP (RFC 9292), known-length ─────────────────────────────────────

function varint(n: number): Buffer {
  if (n < 0x40) return Buffer.from([n]);
  if (n < 0x4000) return u16(0x4000 | n);
  if (n < 0x40000000) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE((0x80000000 | n) >>> 0);
    return b;
  }
  throw new OhttpFailure("a Binary HTTP field is too long");
}
const vec = (b: Uint8Array) => Buffer.concat([varint(b.length), b]);

/** A known-length Binary HTTP request over https. Header names must be lower case. */
export function bhttpRequest(method: string, authority: string, path: string, headers: Record<string, string>, content: Uint8Array): Buffer {
  const fields = Object.entries(headers).flatMap(([k, v]) => [vec(ascii(k)), vec(Buffer.from(v, "utf8"))]);
  return Buffer.concat([varint(0), vec(ascii(method)), vec(ascii("https")), vec(ascii(authority)), vec(ascii(path)), vec(Buffer.concat(fields)), vec(content), varint(0)]);
}

/** Bounds-checked reads over one buffer. */
function reader(b: Uint8Array) {
  let at = 0;
  const malformed = () => new OhttpFailure("the Binary HTTP response is malformed");
  const r = {
    done: () => at >= b.length,
    varint(): number {
      if (at >= b.length) throw malformed();
      const len = 1 << (b[at]! >> 6);
      if (len === 8 || at + len > b.length) throw malformed();
      let n = b[at]! & 0x3f;
      for (let i = 1; i < len; i++) n = n * 256 + b[at + i]!;
      at += len;
      return n;
    },
    bytes(): Buffer {
      const n = r.varint();
      if (at + n > b.length) throw malformed();
      const out = Buffer.from(b.subarray(at, at + n));
      at += n;
      return out;
    },
    rest: () => b.subarray(at),
  };
  return r;
}

function fields(section: Buffer): Record<string, string> {
  const r = reader(section);
  const out: Record<string, string> = {};
  while (!r.done()) {
    const name = r.bytes().toString("latin1").toLowerCase();
    out[name] = r.bytes().toString("latin1");
  }
  return out;
}

/**
 * Parses a known-length Binary HTTP response. A message may end early (sections absent = empty, RFC 9292 §3.8),
 * and anything after it must be zero padding.
 */
export function bhttpResponse(bytes: Uint8Array): { status: number; headers: Record<string, string>; content: Buffer } {
  const r = reader(bytes);
  if (r.varint() !== 1) throw new OhttpFailure("not a known-length Binary HTTP response");
  let status = r.varint();
  while (status >= 100 && status < 200) {
    if (!r.done()) r.bytes(); // an informational response's fields
    status = r.varint();
  }
  if (status < 200 || status > 599) throw new OhttpFailure("the Binary HTTP response has no valid status");
  const headers = r.done() ? {} : fields(r.bytes());
  const content = r.done() ? Buffer.alloc(0) : r.bytes();
  if (!r.done()) r.bytes(); // trailers, ignored
  if (r.rest().some((x) => x !== 0)) throw new OhttpFailure("the Binary HTTP response has data after its end");
  return { status, headers, content };
}
