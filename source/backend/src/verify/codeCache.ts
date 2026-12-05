// @pipeline verified-reads
/**
 * Contract code by its keccak hash, in memory and on disk (owner-only). Content-addressed: a file is
 * used only if its bytes hash to its name, so a corrupted or planted file is ignored and refetched,
 * never run.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex, keccak256, type Hex } from "viem";
import type { CodeCache } from "./state";

const NAME = /^0x[0-9a-f]{64}$/;

export function createCodeCache(dir: string | undefined): CodeCache {
  const memory = new Map<string, Uint8Array>();
  if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    get(codeHash: Hex) {
      const key = codeHash.toLowerCase();
      const hit = memory.get(key);
      if (hit) return hit;
      if (!dir || !NAME.test(key)) return undefined;
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(readFileSync(join(dir, key)));
      } catch {
        return undefined;
      }
      if (keccak256(bytes) !== key) return undefined;
      memory.set(key, bytes);
      return bytes;
    },
    set(codeHash: Hex, code: Uint8Array) {
      const key = codeHash.toLowerCase();
      if (keccak256(code) !== key) throw new Error(`Code ${bytesToHex(code).slice(0, 10)}… does not match its hash.`);
      memory.set(key, code);
      if (dir && NAME.test(key)) {
        try {
          writeFileSync(join(dir, key), code, { mode: 0o600 });
        } catch {
          // the disk copy only saves a download next time
        }
      }
    },
  };
}
