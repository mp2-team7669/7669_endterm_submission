import { createHash } from "node:crypto";
import { z } from "zod";

// Raw CIDv1 with a SHA-256 multihash. Its digest covers the exact snapshot bytes.
const RAW_CID = /^bafkrei[a-z2-7]{52}$/;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const MAX_LEAVES = 1 << 18;
const MAX_BYTES = MAX_LEAVES * 96;
const leavesSchema = z.object({
  leaves: z.array(z.string().regex(/^(?:0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/)).min(1).max(MAX_LEAVES),
});

export function checkAspCid(cid: string): string {
  if (!RAW_CID.test(cid)) throw new Error("The ASP registry has no supported raw snapshot CID.");
  return cid;
}

function rawCid(bytes: Uint8Array): string {
  let pending = 0;
  let bits = 0;
  const cid = ["b"];
  for (const byte of [1, 0x55, 0x12, 32, ...createHash("sha256").update(bytes).digest()]) {
    pending = (pending << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      cid.push(ALPHABET.charAt((pending >> bits) & 31));
    }
  }
  if (bits !== 0) cid.push(ALPHABET.charAt((pending << (5 - bits)) & 31));
  return cid.join("");
}

export async function readAspSnapshot(response: Response, cid: string): Promise<string[]> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("The ASP snapshot gateway refused the request.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("The ASP snapshot exceeds the permitted size.");
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks, size);
  if (rawCid(bytes) !== cid) throw new Error("The ASP snapshot bytes do not match its CID.");
  return leavesSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))).leaves
    .map((leaf) => "0x" + BigInt(leaf).toString(16).padStart(64, "0"));
}
