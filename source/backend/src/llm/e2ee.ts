// @pipeline near-ai
/**
 * NEAR AI Cloud end-to-end encryption, protocol v2, exactly as NEAR documents it
 * (docs.near.ai/cloud/guides/e2ee-chat-completions.md; nearai-cloud-verifier py/encrypted_agent_loop_verifier.py).
 * Pure crypto, no I/O.
 *
 * Each value: hex( ephemeral X25519 pub (32) ‖ nonce (24) ‖ XChaCha20-Poly1305 ciphertext‖tag ), the key is
 * HKDF-SHA256(X25519(ephemeral, recipient), salt none, info "ed25519_encryption", 32), the recipient's Ed25519 key is
 * converted to X25519, and there is no AAD.
 *
 * What v2 does NOT give: the reply goes to the X-Client-Pub-Key header, which nothing binds to the
 * request, so an active gateway or TLS front can swap it, inject messages or forge replies. It protects against passive
 * readers only. v3 ("binds the reply key") is not published: TODO(security), PLACEHOLDER(e2ee-v3).
 */
import { hkdfSync } from "node:crypto";
import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import { ed25519, edwardsToMontgomeryPriv, edwardsToMontgomeryPub, x25519 } from "@noble/curves/ed25519";

const INFO = "ed25519_encryption";
const EPH = 32;
const NONCE = 24;
const TAG = 16;

export class E2eeFailure extends Error {}

const deriveKey = (shared: Uint8Array) => new Uint8Array(hkdfSync("sha256", shared, new Uint8Array(0), INFO, 32));

/** Encrypts `plaintext` to the holder of the Ed25519 key `recipientEd25519Hex`. A fresh ephemeral key and nonce each call. */
export function encryptTo(recipientEd25519Hex: string, plaintext: string): string {
  if (!/^[0-9a-f]{64}$/.test(recipientEd25519Hex)) throw new E2eeFailure("the recipient key is not a 32-byte ed25519 key");
  let recipient: Uint8Array;
  try {
    recipient = edwardsToMontgomeryPub(recipientEd25519Hex);
  } catch {
    throw new E2eeFailure("the recipient key is not a valid ed25519 point");
  }
  const ephemeral = x25519.utils.randomPrivateKey();
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
  const ct = xchacha20poly1305(deriveKey(x25519.getSharedSecret(ephemeral, recipient)), nonce).encrypt(new TextEncoder().encode(plaintext));
  return Buffer.concat([x25519.getPublicKey(ephemeral), nonce, ct]).toString("hex");
}

export interface ClientKey {
  /** The Ed25519 public key, hex: X-Client-Pub-Key. */
  publicHex: string;
  /** Decrypts a value encrypted to this key; throws E2eeFailure on anything that is not one. */
  open(hex: string): string;
}

/** A per-request Ed25519 keypair. The private key stays in this closure. `seed` is for tests only. */
export function newClientKey(seed: Uint8Array = ed25519.utils.randomPrivateKey()): ClientKey {
  const x25519Secret = edwardsToMontgomeryPriv(seed);
  return {
    publicHex: Buffer.from(ed25519.getPublicKey(seed)).toString("hex"),
    open(hex) {
      if (!/^(?:[0-9a-f]{2})+$/i.test(hex) || hex.length / 2 < EPH + NONCE + TAG) throw new E2eeFailure("not an encrypted value");
      const b = Buffer.from(hex, "hex");
      try {
        const key = deriveKey(x25519.getSharedSecret(x25519Secret, b.subarray(0, EPH)));
        return new TextDecoder("utf-8", { fatal: true }).decode(xchacha20poly1305(key, b.subarray(EPH, EPH + NONCE)).decrypt(b.subarray(EPH + NONCE)));
      } catch {
        throw new E2eeFailure("the value failed decryption");
      }
    },
  };
}
