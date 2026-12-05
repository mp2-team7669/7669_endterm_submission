// @pipeline near-ai
/**
 * The check on a reply's signature (goal 261127-gpu-sig). Pure, no I/O. NEAR's model proxy (nearai/inference-proxy
 * src/proxy.rs) signs `"<model>:<sha256 request body>:<sha256 response body>"` with the model's ed25519 key and
 * serves it at `GET /v1/signature/{chat_id}?signing_algo=ed25519`.
 *
 * Proves the reply bytes we received, and the hash of our exact request body, were signed by the ATTESTED model key
 * (never the key the signature response names). So nothing between the gateway and the model can forge a reply
 * (our E2EE client key is public). It does not prove that a malicious gateway sent our prompt: the proxy lets its
 * trusted caller supply the request hash (X-Request-Hash), TODO(security). A replayed old reply fails: our request
 * body carries fresh E2EE ciphertext, so its hash is new.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";

const Hex = (bytes: number) => z.string().regex(new RegExp(`^(?:0x)?[0-9a-fA-F]{${bytes * 2}}$`));
export const SignatureResponse = z.looseObject({
  text: z.string().max(1024),
  signature: Hex(64),
  signing_address: Hex(32),
  signing_algo: z.literal("ed25519"),
});

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

/** Ed25519 (node:crypto): does `signatureHex` sign `message` under the 32-byte public key `keyHex`? */
export function verifyEd25519(keyHex: string, message: Uint8Array, signatureHex: string): boolean {
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, Buffer.from(keyHex, "hex")]), format: "der", type: "spki" });
  return verify(null, message, key, Buffer.from(signatureHex, "hex"));
}
const bare = (hex: string) => hex.replace(/^0x/, "").toLowerCase();

/** null when the signature covers exactly this request and reply under the attested key; else why not (no values). */
export function replySignatureProblem(
  body: unknown,
  expect: { model: string; request: Uint8Array; response: Uint8Array; modelKey: string },
): string | null {
  const sig = SignatureResponse.safeParse(body);
  if (!sig.success) return "the reply's signature is missing or malformed";
  if (bare(sig.data.signing_address) !== bare(expect.modelKey)) return "the reply is signed by another key than the attested model key";
  if (sig.data.text !== `${expect.model}:${sha256(expect.request)}:${sha256(expect.response)}`) return "the reply's signature covers another request, reply or model";
  const ok = verifyEd25519(bare(expect.modelKey), Buffer.from(sig.data.text, "utf8"), bare(sig.data.signature));
  return ok ? null : "the reply's signature does not verify with the attested model key";
}
