/**
 * The one Tor client of the sidecar (docs/tasks/harness-pipeline.md WP4). Node only.
 *
 * tor-js runs Arti (the Tor Project's Rust client) as WebAssembly; in Node it opens relay
 * connections over TCP directly, so no gateway is needed. The client is created on first use (or by
 * `llm.warm` when the app starts), kept warm for the life of the sidecar, and closed on exit.
 *
 * Circuits: every request carries an isolation key. freshCircuit() moves to a new key, so the next
 * request builds a new circuit (and so a new exit): used when a request failed at the network level.
 * The key is a local label; it never leaves the client.
 *
 * ALWAYS ON: nothing here or in its callers falls back to a direct connection to a remote host (only a
 * service configured on this computer, such as a loopback judge URL, is reached locally).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { logger } from "../utils/logger";
import { restrictToOwner, transactionRoot } from "../wallet/localPaths";

export interface TorRequestInit {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** Which circuit group: requests under different keys are not linkable to one another. Default "llm". */
  isolationKey?: string;
}

/**
 * sha256 of the tor-js code that runs: the wasm-file entry (self-contained, no relative imports) and
 * the Arti WASM it reads from disk. Checked before tor-js is imported; a mismatch refuses to start Tor.
 * Update both together with the tor-js pin in backend/package.json.
 */
const TOR_JS_SHA256 = {
  "dist/entryPoints/wasm-file/index.js": "e5e2a7739f093e0c59ed7395901f4ca6c596489a56cfe548e5feea8819b5c809",
  "dist/tor_js_bg.wasm": "071ffb356bdacbf37da1a5549f653ed23f6919a2a856335d082affabfc08fb3d",
} as const;

let verified: Promise<void> | undefined;

/** Throws unless the tor-js package at `root` has exactly the pinned bytes. */
export async function checkTorJs(root: string): Promise<void> {
  for (const [file, expected] of Object.entries(TOR_JS_SHA256)) {
    const actual = createHash("sha256").update(await readFile(join(root, file))).digest("hex");
    if (actual !== expected) throw new Error(`tor-js ${file} does not match its pinned hash. Tor was not started.`);
  }
}

/** The installed tor-js package folder, found the way Node resolves it from here. */
export function torJsRoot(): string {
  const root = (createRequire(import.meta.url).resolve.paths("tor-js") ?? [])
    .map((dir) => join(dir, "tor-js"))
    .find((dir) => existsSync(join(dir, "package.json")));
  if (!root) throw new Error("tor-js is not installed. Tor was not started.");
  return root;
}

/** Refuses to start Tor when the installed tor-js differs from the pinned bytes. Checked once per process. */
export function verifyTorJs(): Promise<void> {
  verified ??= (async () => checkTorJs(torJsRoot()))();
  return verified;
}

/** What the NEAR client and the attestation check need: fetch through Tor, and new circuits on demand. */
export interface TorFetcher {
  fetch(url: string, init?: TorRequestInit): Promise<Response>;
  /** The next request uses a new circuit. */
  freshCircuit(): void;
  /** Resolves when bootstrapped; rejects if Tor cannot start. */
  ready(): Promise<void>;
  state(): "starting" | "ready" | "failed" | "closed";
  close(): void;
}

/** Where Arti caches the public directory (consensus, microdescriptors). */
export function torCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PAWS_TOR_DIR ?? join(dirname(transactionRoot(env)), "tor-cache");
}

interface TorClientLike {
  fetch(url: string, init?: TorRequestInit & { anonOptions?: { isolationKey?: string } }): Promise<Response>;
  ready(): Promise<void>;
  close(): void;
}

/** tor-js's storage without locking (its TorStorageSimple), as FilesystemStorage implements it. */
export interface CacheStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(prefix: string): Promise<string[]>;
  getAll(prefix: string): Promise<[string, string][]>;
}

/** Runs at most `max` tasks at once; the rest wait their turn. */
function limiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((start) => waiting.push(start));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/**
 * tor-js 0.4.4's FilesystemStorage keeps one file per relay (about 9,650) and reads and writes them
 * all at once. On Windows that runs the sidecar out of file handles (EMFILE):
 *   - getAll() fails, and so does the next file the sidecar opens, starting with .env.local for the
 *     NEAR key, so every LLM call fails;
 *   - writes fail half way and leave empty files (the consensus among them), and the next start
 *     fails with "corrupted data in cache".
 * This lets at most `maxOpen` file operations run at once. Delete it once tor-js bounds its own.
 */
export function boundedCache(inner: CacheStorage, maxOpen = 64): CacheStorage {
  const run = limiter(maxOpen);
  return {
    get: (key) => run(() => inner.get(key)),
    set: (key, value) => run(() => inner.set(key, value)),
    delete: (key) => run(() => inner.delete(key)),
    keys: (prefix) => run(() => inner.keys(prefix)),
    async getAll(prefix) {
      const keys = await run(() => inner.keys(prefix));
      const values = await Promise.all(keys.map((key) => run(() => inner.get(key))));
      return keys.flatMap((key, i): [string, string][] => {
        const value = values[i];
        return value == null ? [] : [[key, value]];
      });
    },
  };
}

/** Arti's wording (tor-js 0.4.4) for a cache or state it refuses to read; recheck when the pin moves. */
const CORRUPTED = /corrupted data in (?:cache|persistent state)/i;

/** A write cut off by a killed process leaves an empty file, which Arti then refuses as corrupted. */
function removeEmptyFiles(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // not created yet
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (st.isFile() && st.size === 0) rmSync(path);
    } catch {
      // gone already
    }
  }
}

/** The cache folder, owner-only like the RPC client's: its guard state is this computer's relay choice. */
export function openTorCache(dir: string): void {
  mkdirSync(dir, { recursive: true });
  restrictToOwner(dir);
}

/** The LLM's Tor cache holds only relay directory data and guard state: clearing it means one slower start. */
function clearCache(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  openTorCache(dir);
  logger.warn("The LLM's Tor cache was damaged and has been cleared; the next connection starts fresh");
}

/**
 * The real client. tor-js is imported lazily so nothing loads the WASM until an LLM call is made.
 * A damaged cache (e.g. after the process was killed mid-write) is cleared on a failed start, so the
 * next attempt (a fresh client: failed starts are not cached) can connect.
 */
async function createTorClient(cacheDir: string): Promise<TorClientLike> {
  await verifyTorJs();
  const tor = await import("tor-js/wasm-file");
  openTorCache(cacheDir);
  removeEmptyFiles(cacheDir);
  const storage = tor.storage.addLocking(boundedCache(new tor.storage.FilesystemStorage(cacheDir)), "paws-tor");
  const client = new tor.TorClient({ storage, logLevel: "warn" });
  return {
    fetch: (url, init) => client.fetch(url, init),
    ready: () =>
      client.ready().catch((e: unknown) => {
        if (CORRUPTED.test(e instanceof Error ? e.message : String(e))) clearCache(cacheDir);
        throw e;
      }),
    close: () => client.close(),
  };
}

/** Answers that say this exit is blocked or rate-limited by the service, not that the request is wrong. */
export const EXIT_REFUSED: ReadonlySet<number> = new Set([403, 429]);

export function createTorFetcher(opts: { cacheDir?: string; create?: (cacheDir: string) => Promise<TorClientLike> } = {}): TorFetcher {
  const create = opts.create ?? createTorClient;
  const cacheDir = opts.cacheDir ?? torCacheDir();
  let client: Promise<TorClientLike> | null = null;
  let state: "starting" | "ready" | "failed" | "closed" = "starting";
  let generation = 0;
  /** Per isolation key: how many times its circuit was replaced after a failure. */
  const generations = new Map<string, number>();
  const session = Math.random().toString(36).slice(2, 10);
  const circuitOf = (key: string) => `paws-${key}-${session}-${generation}-${generations.get(key) ?? 0}`;
  const replace = (key: string) => generations.set(key, (generations.get(key) ?? 0) + 1);

  const get = (): Promise<TorClientLike> => {
    if (state === "closed") return Promise.reject(new Error("Tor client is closed"));
    if (!client) {
      state = "starting";
      client = create(cacheDir).then(
        async (c) => {
          await c.ready();
          state = "ready";
          return c;
        },
        (e: unknown) => {
          throw e;
        },
      );
      // A failed start is not cached: the next call tries again (e.g. the network came back).
      client.catch(() => {
        state = "failed";
        client = null;
      });
    }
    return client;
  };

  return {
    // A circuit that fails, or whose exit the service blocks or rate-limits (403, 429), is replaced for
    // the next request with that key: otherwise one bad exit fails every request for ~10 minutes.
    async fetch(url, { isolationKey = "llm", ...init } = {}) {
      const c = await get();
      try {
        const response = await c.fetch(url, { ...init, anonOptions: { isolationKey: circuitOf(isolationKey) } });
        if (EXIT_REFUSED.has(response.status)) replace(isolationKey);
        return response;
      } catch (e) {
        if (!init.signal?.aborted) replace(isolationKey);
        throw e;
      }
    },
    freshCircuit() {
      generation++;
    },
    async ready() {
      await get();
    },
    state: () => state,
    close() {
      state = "closed";
      const c = client;
      client = null;
      void c?.then((x) => x.close()).catch(() => {});
    },
  };
}
