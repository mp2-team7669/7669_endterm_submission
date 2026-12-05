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
 * ALWAYS ON: there is no direct-HTTPS fallback anywhere in this module or its callers.
 */
import { dirname, join } from "node:path";
import { defaultVaultPath } from "../wallet/ows";

export interface TorRequestInit {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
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

/** Where Arti caches the public directory (consensus, microdescriptors): next to the OWS vault. */
export function torCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PAWS_TOR_DIR ?? join(dirname(defaultVaultPath(env)), "tor-cache");
}

interface TorClientLike {
  fetch(url: string, init?: TorRequestInit & { anonOptions?: { isolationKey?: string } }): Promise<Response>;
  ready(): Promise<void>;
  close(): void;
}

/** The real client. tor-js is imported lazily so nothing loads the WASM until an LLM call is made. */
async function createTorClient(cacheDir: string): Promise<TorClientLike> {
  const tor = await import("tor-js/wasm-file");
  return new tor.TorClient({ storage: tor.storage.addLocking(new tor.storage.FilesystemStorage(cacheDir), "paws-tor"), logLevel: "warn" });
}

export function createTorFetcher(opts: { cacheDir?: string; create?: (cacheDir: string) => Promise<TorClientLike> } = {}): TorFetcher {
  const create = opts.create ?? createTorClient;
  const cacheDir = opts.cacheDir ?? torCacheDir();
  let client: Promise<TorClientLike> | null = null;
  let state: "starting" | "ready" | "failed" | "closed" = "starting";
  let generation = 0;
  const session = Math.random().toString(36).slice(2, 10);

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
    async fetch(url, init = {}) {
      const c = await get();
      return c.fetch(url, { ...init, anonOptions: { isolationKey: `paws-llm-${session}-${generation}` } });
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
