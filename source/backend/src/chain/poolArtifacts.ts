import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ArtifactSpec {
  readonly file: string;
  readonly cid: string;
  readonly sha256: string;
}

export const POOL_ARTIFACTS: readonly ArtifactSpec[] = [
  {
    file: "deposit.wasm",
    cid: "QmbFwUiZywpkCd9AYr3xiVJN2K99ma7raz5FvAS8A8j8DD",
    sha256: "833e7b3c44a900a95496009a36284e11f57ba0385fab6b63f92075750817550a",
  },
  {
    file: "deposit.zkey",
    cid: "QmapgvDJc2ZSA3FLi9YwA7vd7QNThD2LKa17Zyn4pnDQ6S",
    sha256: "0e64b6d15ea540b3ab04d5596ab45d1ed6df0872e0261a850039372104837b30",
  },
  {
    file: "ragequit.wasm",
    cid: "QmfJSLSutPLJgRbtmothHAn3jFpKmXUwFnAdjecCEmJFQz",
    sha256: "95108046f922d9cb08a1d4e42c88708af03233551a5e13a7118d7a6eff5d31c4",
  },
  {
    file: "ragequit.zkey",
    cid: "Qmeqe43QyQcASay6pkAw66N3ceSWNipVYShbd2hLvHxfZD",
    sha256: "3b0d2c3fdf26363be409dc4f01f5beb1c3cbc3b07a0c1ddb9e825e22e46d9bf4",
  },
  {
    file: "transact_1x1.wasm",
    cid: "QmYLFBpsJzeKXDfxcKdwz4rrhZTDoWiYyHNkDyreFrFrau",
    sha256: "bd13ab4130320f095cdee83b42e27877fc6c17f18be3fbdfc55436d33689d262",
  },
  {
    file: "transact_1x1.zkey",
    cid: "QmTwJqccgYF7bVvVDVHFGnB96tXQLyhRLohaFm3drKs1hr",
    sha256: "ba00dc63d1ef0b09a49dbf9348430362ef18dca5309ad5b6f06a896349c4c80a",
  },
];

export const IPFS_GATEWAYS = [
  "https://gateway.pinata.cloud/ipfs",
  "https://ipfs.io/ipfs",
  "https://dweb.link/ipfs",
] as const;

export const IPFS_HOSTS: ReadonlySet<string> = new Set(IPFS_GATEWAYS.map((u) => new URL(u).hostname));

export function hasPinnedArtifacts(dir: string): boolean {
  try {
    return POOL_ARTIFACTS.every((spec) => {
      const bytes = readFileSync(join(dir, spec.file));
      return createHash("sha256").update(bytes).digest("hex") === spec.sha256;
    });
  } catch {
    return false;
  }
}

export async function ensurePinnedArtifacts(
  defaultDir: string,
  fetchFn: (url: string) => Promise<Response>,
  overrideDir?: string,
): Promise<string> {
  if (overrideDir && hasPinnedArtifacts(overrideDir)) {
    return overrideDir;
  }
  if (hasPinnedArtifacts(defaultDir)) {
    return defaultDir;
  }
  mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
  for (const spec of POOL_ARTIFACTS) {
    const dest = join(defaultDir, spec.file);
    try {
      const existing = readFileSync(dest);
      if (createHash("sha256").update(existing).digest("hex") === spec.sha256) continue;
    } catch {
      // missing; download below
    }
    let downloaded: Buffer | null = null;
    const errors: string[] = [];
    for (const gateway of IPFS_GATEWAYS) {
      try {
        const res = await fetchFn(`${gateway}/${spec.cid}`);
        if (!res.ok) {
          await res.body?.cancel();
          errors.push(`${new URL(gateway).hostname}: HTTP ${res.status}`);
          continue;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (createHash("sha256").update(buf).digest("hex") !== spec.sha256) {
          errors.push(`${new URL(gateway).hostname}: SHA-256 mismatch`);
          continue;
        }
        downloaded = buf;
        break;
      } catch (e) {
        errors.push(`${new URL(gateway).hostname}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!downloaded) {
      throw new Error(`Could not download pinned circuit artifact ${spec.file}: ${errors.join("; ")}`);
    }
    const tmp = join(defaultDir, `.${spec.file}.tmp-${process.pid}`);
    writeFileSync(tmp, downloaded, { mode: 0o600 });
    renameSync(tmp, dest);
  }
  return defaultDir;
}
