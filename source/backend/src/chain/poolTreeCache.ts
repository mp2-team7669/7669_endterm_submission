// @pipeline verified-reads
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Hex } from "viem";
import { checkoutFile } from "../checkoutFile";
import { POOL_DEPLOY_BLOCK, readPoolKeystoreLeaves, readPoolStateLeaves, type PoolReader, type TreeCache } from "./pool";

export type PoolTree = "state" | "keystore";

// Sepolia finalized block 12263907. Both trees contain public 32-byte leaves.
const checkpointBlock = 12_263_907;
const checkpointHash = "ea71bf58f2ab5806eecc6917a049532ff68fefd9be2863d706894a538d886d17";

async function readTreeCache(file: string): Promise<TreeCache | undefined> {
  try {
    const data: { blockNumber?: unknown; leaves?: unknown } = JSON.parse(await readFile(file, "utf8"));
    if (typeof data?.blockNumber === "number" && Number.isSafeInteger(data.blockNumber)
        && data.blockNumber >= POOL_DEPLOY_BLOCK && Array.isArray(data.leaves)
        && data.leaves.every((l): l is Hex => typeof l === "string" && /^0x[0-9a-fA-F]{64}$/.test(l))) {
      return { blockNumber: data.blockNumber, leaves: data.leaves };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return undefined;
}

async function readCheckpoint(kind: PoolTree): Promise<TreeCache | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(checkoutFile("backend/src/chain/pool-tree-checkpoint.json", new URL("./pool-tree-checkpoint.json", import.meta.url)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (createHash("sha256").update(bytes).digest("hex") !== checkpointHash) {
    throw new Error("The bundled Sepolia pool tree checkpoint failed its integrity check.");
  }
  const leaves: Record<PoolTree, Hex[]> = JSON.parse(bytes.toString("utf8"));
  return { blockNumber: checkpointBlock, leaves: leaves[kind] };
}

/** Cache finalized history. The caller still verifies the reconstructed root before using any leaf. */
export async function updatePoolTreeCache(
  dir: string, kind: PoolTree, rpc: PoolReader, finalized: number, target: number, maxBlocks?: number,
): Promise<TreeCache> {
  const file = join(dir, `${kind}.json`);
  const read = kind === "state" ? readPoolStateLeaves : readPoolKeystoreLeaves;
  const settled = Math.min(target, finalized);
  const saved = await readTreeCache(file);
  let prefix = saved && saved.blockNumber <= settled ? saved : undefined;
  if (settled >= checkpointBlock && (!prefix || prefix.blockNumber < checkpointBlock)) {
    prefix = await readCheckpoint(kind) ?? prefix;
  }
  const cursor = prefix?.blockNumber ?? POOL_DEPLOY_BLOCK - 1;
  const stop = maxBlocks === undefined ? settled : Math.min(settled, cursor + maxBlocks);
  const base = prefix?.blockNumber === stop ? prefix : await read(rpc, stop, prefix);
  if (base.blockNumber > cursor) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(base), { mode: 0o600 });
      const latest = await readTreeCache(file);
      if (!latest || latest.blockNumber < base.blockNumber) await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }
  return maxBlocks === undefined && target > settled ? read(rpc, target, base) : base;
}
