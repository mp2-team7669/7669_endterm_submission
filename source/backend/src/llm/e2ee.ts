// @pipeline near-ai
/**
 * NEAR AI Cloud Ed25519 E2EE v3 (docs.near.ai/cloud/guides/e2ee-chat-completions.md).
 *
 * Each value: hex( ephemeral X25519 pub (32) ‖ nonce (24) ‖ XChaCha20-Poly1305 ciphertext‖tag ), the key is
 * HKDF-SHA256(X25519(ephemeral, recipient), salt none, info "ed25519_encryption", 32), the recipient's Ed25519 key is
 * converted to X25519. Request AAD authenticates the reply public key and protocol field label
 * so the model can reject a substituted reply key before inference. Response fields use empty AAD.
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

/**
 * E2EE v2 (no AAD): only for the Routstr node route, whose node checks the request's header block byte for byte with
 * `x-encryption-version: 2` (driver.patch, ZKRoutstr protocol v1). v2 doesn't bind the reply key to the request, so
 * whoever sits on the path can swap it. TODO(security): v3 on the node route once the protocol's header block moves to 3.
 */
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
  readonly publicHex: string;
  /** Encrypts message content to the attested model with this reply key bound in the v3 AAD. */
  sealMessage(modelKey: string, plaintext: string): string;
  /** Decrypts a value encrypted to this key; throws E2eeFailure on anything that is not one. */
  open(hex: string): string;
}

/** A per-request Ed25519 keypair. The private key stays in this closure. `seed` is for tests only. */
export function newClientKey(seed: Uint8Array = ed25519.utils.randomPrivateKey()): ClientKey {
  const replyPublicKey = Buffer.from(ed25519.getPublicKey(seed));
  const x25519Secret = edwardsToMontgomeryPriv(seed);
  const aad = Buffer.concat([
    Buffer.from("nearai-e2ee-request-v3"),
    Buffer.from([0x02]), // NEAR's Ed25519 suite id
    replyPublicKey,
    Buffer.from([0x00]),
    Buffer.from("messages[].content"),
  ]);
  return {
    publicHex: replyPublicKey.toString("hex"),
    sealMessage(modelKey, plaintext) {
      if (!/^[0-9a-f]{64}$/.test(modelKey)) throw new E2eeFailure("the model key is not a 32-byte ed25519 key");
      const ephemeral = x25519.utils.randomPrivateKey();
      let shared: Uint8Array;
      try {
        shared = x25519.getSharedSecret(ephemeral, edwardsToMontgomeryPub(modelKey));
      } catch {
        throw new E2eeFailure("the model key cannot be used for X25519");
      }
      const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
      const ct = xchacha20poly1305(deriveKey(shared), nonce, aad).encrypt(new TextEncoder().encode(plaintext));
      return Buffer.concat([x25519.getPublicKey(ephemeral), nonce, ct]).toString("hex");
    },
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
