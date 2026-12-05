// @pipeline verified-reads
/**
 * The consensus side: Colibri (corpus.core, MIT) verifies block headers, balances, nonces and receipts
 * against the Ethereum beacon chain's sync committee, on this computer.
 *
 * How it is held:
 * - WASM only. Its native addon is never loaded (C4_DISABLE_NATIVE before import, and the runtime is
 *   checked), and the package's JS and WASM must match pinned hashes before it is imported.
 * - Local proving (`prover: []`): proofs are built here from standard RPC answers; corpus.core's prover
 *   and hosts are never contacted. `debug_getRawBlock`, which public RPCs don't serve, is answered by
 *   our own rebuild (rawBlock.ts).
 * - `VerifiedOnly`: an answer Colibri can't prove is an error, never passed through.
 * - Every request goes through the `fetch` the bridge gives it (Tor, fixed hosts).
 * - First run: the finalized root must agree between two independent beacon APIs; it becomes the
 *   trusted checkpoint. Later runs continue from the stored sync state.
 * - The request cache never stores anything naming a moving point of the chain (head, latest,
 *   finalized, optimistic), so a stale answer can't stand in for a fresh one.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Hex } from "viem";
import { rebuildRawBlock } from "./rawBlock";

export const SEPOLIA_CHAIN_ID = 11155111;

/**
 * sha256 over the package's top-level .js and .wasm files (name and hash of each, sorted): the code
 * that runs in WASM mode. Update with the version pin in backend/package.json.
 */
const COLIBRI_DIGEST = "dc69560f18a59a05343ea55e23688970ba4207411d88d33b42fc3548af304f87";

export interface ConsensusEndpoints {
  /** Execution RPCs Colibri builds its proofs from (also used for the raw-block rebuild). */
  rpcs: readonly string[];
  /** Beacon APIs serving light-client updates. */
  beacon: readonly string[];
  /** Two independent beacon APIs that must agree on the finalized root at first run. */
  anchorSources: readonly [string, string];
}

export interface Consensus {
  request(method: string, params: unknown[]): Promise<unknown>;
  runtime: "wasm";
}

/** The installed Colibri package folder. */
function colibriRoot(): string {
  return dirname(createRequire(import.meta.url).resolve("@corpus-core/colibri-stateless/package.json"));
}

/** Digest of the package's top-level .js and .wasm files. */
async function colibriDigest(root: string): Promise<string> {
  const files = readdirSync(root).filter((f) => f.endsWith(".js") || f.endsWith(".wasm")).sort();
  const outer = createHash("sha256");
  for (const f of files) outer.update(`${f} ${createHash("sha256").update(await readFile(join(root, f))).digest("hex")}\n`);
  return outer.digest("hex");
}

const MOVING = /"(latest|pending|safe|finalized)"/;
const MOVING_URL = /head|latest|finality|optimistic|finalized/i;
const finalizedSchema = z.object({ data: z.object({ root: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }) });

/** Bytes kept by Colibri (sync state, headers), under the app data folder; keys become safe file names. */
function fileStorage(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = (key: string) => join(dir, key.replace(/[^A-Za-z0-9_.-]/g, "_"));
  return {
    get: (key: string): Uint8Array | null => {
      try {
        return new Uint8Array(readFileSync(path(key)));
      } catch {
        return null;
      }
    },
    set: (key: string, value: Uint8Array) => writeFileSync(path(key), value, { mode: 0o600 }),
    del: (key: string) => {
      try {
        unlinkSync(path(key));
      } catch {
        // already gone
      }
    },
  };
}

/** The finalized beacon root, only if both sources agree. */
export async function agreedFinalizedRoot(fetchFn: typeof fetch, sources: readonly [string, string]): Promise<Hex> {
  const roots = await Promise.all(
    sources.map(async (base) => {
      const response = await fetchFn(`${base}/eth/v1/beacon/headers/finalized`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`A beacon API answered HTTP ${response.status}.`);
      return finalizedSchema.parse(await response.json()).data.root.toLowerCase();
    }),
  );
  if (roots[0] !== roots[1]) throw new Error("The two beacon APIs disagree on the finalized block; the wallet won't start verification on either.");
  return `0x${roots[0]!.slice(2)}`;
}

export interface ConsensusOptions {
  endpoints: ConsensusEndpoints;
  /** Every Colibri request (Tor, fixed hosts). */
  fetch: typeof fetch;
  /** Answers execution JSON-RPC for the raw-block rebuild (the proof provider). */
  rpc: (method: string, params: unknown[]) => Promise<unknown>;
  storageDir: string;
  /** Tests only: skip the package hash check. */
  skipIntegrity?: boolean;
}

export async function createConsensus(opts: ConsensusOptions): Promise<Consensus> {
  const root = colibriRoot();
  if (!opts.skipIntegrity) {
    const digest = await colibriDigest(root);
    if (digest !== COLIBRI_DIGEST) throw new Error("The light client's files don't match their pinned hashes. Verification was not started.");
  }
  // WASM only: the native addon path is never tried, whatever the environment says.
  process.env.C4_DISABLE_NATIVE = "1";
  delete process.env.C4_FORCE_NATIVE;
  delete process.env.C4_NATIVE_ADDON;
  const mod = await import("@corpus-core/colibri-stateless");
  // Colibri's default Node WASM loader uses `new URL('./c4w.wasm', import.meta.url).pathname`, which
  // starts with `/E:/...` on Windows and fails `fs.readFileSync` with `E:\E:\...`. Passing the OS path
  // via `set_wasm_url` bypasses `URL.pathname` without touching the pinned package files.
  mod.set_wasm_url(join(root, "c4w.wasm"));
  const runtime = await mod.getRuntime();
  if (runtime.kind !== "wasm") throw new Error("The light client did not start in WASM mode. Verification was not started.");

  await mod.default.register_storage(fileStorage(join(opts.storageDir, "colibri")));
  const anchorFile = join(opts.storageDir, "anchor");
  let trusted: Hex | undefined;
  if (!existsSync(anchorFile)) {
    trusted = await agreedFinalizedRoot(opts.fetch, opts.endpoints.anchorSources);
  }

  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? init.body : undefined;
    const method = body ? methodOf(body) : undefined;
    if (method === "debug_getRawBlock" && body) {
      const request = rawBlockRequest.parse(JSON.parse(body));
      const raw = await rebuildRawBlock(opts.rpc, request.params[0]);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: raw }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return opts.fetch(url, init);
  };
  const memory = new Map<string, Uint8Array>();
  const keyOf = (req: { method: string; url: string; payload: unknown }) => `${req.method}|${req.url}|${JSON.stringify(req.payload ?? "")}`;
  const client = new mod.default({
    chainId: SEPOLIA_CHAIN_ID,
    rpcs: [...opts.endpoints.rpcs],
    beacon_apis: [...opts.endpoints.beacon],
    checkpointz: [],
    prover: [],
    prover_mode: "local",
    proofStrategy: mod.Strategy.VerifiedOnly,
    logs_completeness: true,
    ...(trusted ? { trusted_checkpoint: trusted } : {}),
    fetch: fetchFn,
    warningHandler: async () => {},
    cache: {
      cacheable: (req) => !MOVING.test(JSON.stringify(req.payload ?? "")) && !MOVING_URL.test(String(req.url ?? "")),
      get: (req) => memory.get(keyOf(req)) ?? null,
      set: (req, data) => {
        memory.set(keyOf(req), data);
      },
    },
  });
  return {
    runtime: "wasm",
    async request(method, params) {
      const result = await client.request({ method, params });
      if (trusted) {
        writeFileSync(anchorFile, trusted, { mode: 0o600 });
        trusted = undefined;
      }
      return result;
    },
  };
}

const rawBlockRequest = z.object({ id: z.union([z.number(), z.string()]), params: z.tuple([z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((v): Hex => `0x${v.slice(2)}`)]).rest(z.unknown()) });
function methodOf(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return z.object({ method: z.string() }).safeParse(parsed).data?.method;
  } catch {
    return undefined;
  }
}
