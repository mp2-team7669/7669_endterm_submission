// @pipeline tor
/**
 * The only way PAWS's Node processes send Ethereum JSON-RPC to a remote endpoint: through Tor.
 * One shared TorJS client per process (tor-js/wasm-file: Arti compiled to WebAssembly, loaded from
 * the installed package, never from a CDN). It reaches Tor relays over direct TCP; no Tor daemon is
 * needed. HTTPS runs end to end, from inside TorJS to the RPC provider.
 *
 * Users: server/bridge.ts (the app's three RPC clients: viem `client`, sendRpc(), scheduledRpc()),
 * the wallet and paws CLIs (cli/txCommands.ts, cli/paws/send.ts) and `pnpm transport`. Only the
 * transport changes: endpoints, requests, timeouts and retries are the callers' own.
 *
 * Routing (routeOf):
 *   remote https endpoint ... through Tor, once the client is ready
 *   remote http endpoint .... refused (the Tor exit relay could read it)
 *   loopback endpoint ....... Node's fetch: it never leaves this computer (HELIOS / LOCAL modes,
 *                             http://127.0.0.1:...). Helios's own upstream traffic is not Tor-routed.
 * Nothing is ever sent directly to a remote host. While Tor starts, after it failed to start and after
 * close(), remote requests are refused with a TransportError and nothing is sent. A failed request is
 * returned to the caller, never retried directly. A failed bootstrap is retried in the background.
 *
 * Circuits: every request carries an isolation key from `isolationKey()` (the bridge keys a request by
 * the account it concerns: see bridge.ts isolationFor). Requests under different keys use different
 * circuits, so the provider cannot link one account's requests to another's. A request that fails or
 * times out (REQUEST_TIMEOUT_MS) moves its key to a new circuit for the next request.
 *
 * PAWS_RPC_TRANSPORT: unset or TOR. DIRECT was removed; it, and any other value, refuse every request.
 *
 * Not Ethereum RPC, so not here: the model, web search, market data, prices and the judge API go
 * through Tor too, on their own circuits (server/egress.ts).
 * Tor hides this computer's IP address from the RPC provider; it does not hide what is asked. The
 * provider still sees every address queried and every transaction sent.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isLoopbackHost } from "../src/chain/rpc";
import { boundedCache, EXIT_REFUSED, type TorFetcher, verifyTorJs } from "../src/llm/tor";
import { logger } from "../src/utils/logger";
import { restrictToOwner, transactionRoot } from "../src/wallet/localPaths";

export type TransportMode = "TOR" | "INVALID";
/** idle: not started yet (no remote endpoint was needed so far). */
export type TransportState = "idle" | "initializing" | "ready" | "degraded" | "unavailable" | "closed";

export interface TransportStatus {
  mode: TransportMode;
  state: TransportState;
  /** Short, generic reason when Tor is not ready. Never a URL, a path or a TorJS setting. */
  error?: string;
}

/** The part of tor-js's TorClient used here (tests pass a fake). */
export interface TorLike {
  ready(): Promise<void>;
  fetch(url: string, init?: TorFetchInit): Promise<Response>;
  close(): void;
}

/** The request fields TorClient.fetch takes (tor-js FetchInit), as far as JSON-RPC needs them. */
export interface TorFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | ArrayBuffer;
  signal?: AbortSignal;
  anonOptions?: { isolationKey?: string };
}

export type TransportErrorCode =
  | "TOR_NOT_READY"
  | "TOR_UNAVAILABLE"
  | "TOR_CLOSED"
  | "TOR_HTTPS_REQUIRED"
  | "TOR_UNSUPPORTED_REQUEST"
  | "TRANSPORT_CONFIG";

/** A request the transport refused. Nothing was sent; `retryable` says whether trying later can help. */
export class TransportError extends Error {
  override name = "TransportError";
  constructor(
    readonly code: TransportErrorCode,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface RpcTransport {
  readonly mode: TransportMode;
  /** For createRpcClient's `fetch` and viem's `fetchFn`. */
  readonly fetch: typeof fetch;
  /**
   * The same Tor client on a named circuit group with its own deadline:
   * how the bridge's other services share this one client (serviceFetcher).
   */
  fetchAs(group: string, timeoutMs: number): typeof fetch;
  status(): TransportStatus;
  /** Where a request to `url` goes (routeOf for this transport's mode); "tor" means through Tor. */
  route(url: string): Route;
  /** Starts Tor if needed; resolves once it is ready, rejects if the current attempt fails. */
  whenReady(): Promise<void>;
  /** Closes the Tor client. Later requests are refused. */
  close(): void;
}

/** A request through Tor that takes longer than this fails, and its key moves to a new circuit. */
export const REQUEST_TIMEOUT_MS = 20_000;

/** Delays before retrying a failed bootstrap; the last one repeats. */
const BOOTSTRAP_RETRY_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000];

/**
 * TorJS's cross-process lock for a storage folder. tor-js always puts the lock file in
 * ~/.local/share/<name>/.lock, whatever the folder; a process that finds it taken keeps its writes
 * in memory. PAWS uses one name for its one folder (defaultTorStorageDir).
 */
const TOR_LOCK_NAME = "paws-tor-js";

/** Where TorJS keeps its state (consensus, guards), alongside the transaction directory. */
export function defaultTorStorageDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(transactionRoot(env)), "tor-js");
}

/** Unset, "" or TOR (any case) -> TOR. Anything else (DIRECT included) -> INVALID, with the reason. */
export function parseTransportMode(raw: string | undefined): { mode: "TOR" } | { mode: "INVALID"; error: string } {
  const value = (raw ?? "").trim().toUpperCase();
  if (value === "" || value === "TOR") return { mode: "TOR" };
  if (value === "DIRECT") {
    return {
      mode: "INVALID",
      error: "PAWS_RPC_TRANSPORT=DIRECT was removed: PAWS sends remote Ethereum RPC only through Tor. Unset PAWS_RPC_TRANSPORT. No RPC request is sent until then.",
    };
  }
  return { mode: "INVALID", error: "PAWS_RPC_TRANSPORT must be TOR or unset. No RPC request is sent until it is fixed." };
}

/**
 * Where a request goes:
 *   tor                     remote https endpoint
 *   direct-local            loopback endpoint: never leaves this computer, Node's fetch
 *   refused-https-required  remote endpoint that is not https (or not a URL): nothing is sent
 *   refused-config          invalid PAWS_RPC_TRANSPORT: nothing is sent
 * The transport and `pnpm transport` both use this, so they cannot disagree.
 */
export type Route = "tor" | "direct-local" | "refused-https-required" | "refused-config";

export function routeOf(mode: TransportMode, rawUrl: string): Route {
  if (mode === "INVALID") return "refused-config";
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "refused-https-required";
  }
  if (isLoopbackHost(url.hostname)) return "direct-local";
  return url.protocol === "https:" ? "tor" : "refused-https-required";
}

export interface TransportOptions {
  /** PAWS_RPC_TRANSPORT. */
  mode?: string | undefined;
  /** Folder for TorJS's persistent state. Defaults to defaultTorStorageDir(). */
  storageDir?: string;
  /** Creates the Tor client. Defaults to tor-js/wasm-file. */
  createTor?: () => Promise<TorLike>;
  /** Used only for loopback endpoints. Defaults to the global fetch. */
  directFetch?: typeof fetch;
  retryDelaysMs?: readonly number[];
  /** Start Tor now (default). false: start on the first remote request or whenReady() call. */
  startNow?: boolean;
  /** Called after every state change (not for the initial state). Must not throw. */
  onStateChange?: (status: TransportStatus) => void;
  /** The current request's circuit group (a local label, never sent). Unset: one shared group. */
  isolationKey?: () => string | undefined;
  requestTimeoutMs?: number;
}

export function createRpcTransport(opts: TransportOptions = {}): RpcTransport {
  const parsed = parseTransportMode(opts.mode);
  return parsed.mode === "INVALID" ? refuseAll(parsed.error) : torTransport(opts);
}

function refuseAll(message: string): RpcTransport {
  const refuse = () => new TransportError("TRANSPORT_CONFIG", message, false);
  return {
    mode: "INVALID",
    fetch: async () => {
      throw refuse();
    },
    fetchAs: () => async () => {
      throw refuse();
    },
    status: () => ({ mode: "INVALID", state: "unavailable", error: message }),
    route: (url) => routeOf("INVALID", url),
    whenReady: async () => {
      throw refuse();
    },
    close() {},
  };
}

function torTransport(opts: TransportOptions): RpcTransport {
  const createTor = opts.createTor ?? (() => loadTorJs(opts.storageDir ?? defaultTorStorageDir()));
  const directFetch = opts.directFetch ?? ((input: string | URL | Request, init?: RequestInit) => fetch(input, init));
  const delays = opts.retryDelaysMs?.length ? opts.retryDelaysMs : BOOTSTRAP_RETRY_MS;

  let state: TransportState = opts.startNow === false ? "idle" : "initializing";
  let error: string | undefined;
  let client: TorLike | null = null;
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let attempt: Promise<void> = Promise.resolve();
  const timeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const session = randomBytes(6).toString("hex");
  /** Per group: how many times its circuit was replaced after a failure. */
  const generations = new Map<string, number>();
  const circuitOf = (group: string) => `paws-rpc-${session}-${group}-${generations.get(group) ?? 0}`;
  /** The next request with this group builds a new circuit. */
  const replace = (group: string) => generations.set(group, (generations.get(group) ?? 0) + 1);

  const closedError = () => new TransportError("TOR_CLOSED", "The Tor client is closed. Nothing was sent.", false);
  /** close() can run while a bootstrap is awaiting, so read the current state, not a narrowed one. */
  const isClosed = () => state === "closed";
  const status = (): TransportStatus => ({ mode: "TOR", state, ...(error && state !== "ready" ? { error } : {}) });
  /** Every state change goes through here, so onStateChange sees all of them. */
  const setState = (next: TransportState, reason?: string) => {
    const changed = next !== state || reason !== error;
    state = next;
    error = reason;
    if (changed && opts.onStateChange) {
      try {
        opts.onStateChange(status());
      } catch {
        // reporting must never change the transport
      }
    }
  };

  /** One bootstrap attempt with a fresh client. On failure: unavailable, then a retry later. */
  const start = () => {
    setState("initializing");
    const current = (async () => {
      const created = await createTor();
      if (isClosed()) {
        created.close();
        throw closedError();
      }
      client = created;
      await created.ready();
    })();
    attempt = current.then(
      () => {
        if (isClosed()) throw closedError();
        failures = 0;
        setState("ready");
      },
      (e: unknown) => {
        if (isClosed()) throw closedError();
        logger.warn("Tor bootstrap failed", { reason: describe(e) });
        setState("unavailable", "Tor could not start. Retrying in the background.");
        client?.close();
        client = null;
        const delay = delays[Math.min(failures, delays.length - 1)]!;
        failures++;
        retryTimer = setTimeout(start, delay);
        retryTimer.unref?.(); // never keeps the process alive on its own
        throw e;
      },
    );
    attempt.catch(() => {}); // awaited only through whenReady()
  };
  if (state === "initializing") start();

  const send = async (input: string | URL | Request, init: RequestInit | undefined, group: string, deadlineMs: number): Promise<Response> => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      throw new TransportError("TOR_UNSUPPORTED_REQUEST", "The RPC transport takes a URL, not a Request object. Nothing was sent.", false);
    }
    const target = String(input); // sent exactly as given
    new URL(target); // an invalid URL fails here, as it would with fetch
    const route = routeOf("TOR", target);
    if (route === "direct-local") return directFetch(input, init); // stays on this computer
    if (route !== "tor") {
      throw new TransportError(
        "TOR_HTTPS_REQUIRED",
        "Remote RPC endpoints must be https:// (the Tor exit relay could read plain http). Nothing was sent.",
        false,
      );
    }
    if (state === "closed") throw closedError();
    if (state === "idle") start();
    if (state === "initializing") throw new TransportError("TOR_NOT_READY", "Tor is still starting. Nothing was sent; try again shortly.", true);
    if (state === "unavailable" || !client) {
      throw new TransportError("TOR_UNAVAILABLE", "Tor is unavailable, and remote RPC never goes over a direct connection. Nothing was sent.", true);
    }
    const torInit = toTorInit(init);
    const callerSignal = torInit.signal;
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    try {
      // Raced as well as passed: a stalled circuit must not hold the caller past the deadline.
      const response = await Promise.race([
        client.fetch(target, { ...torInit, signal, anonOptions: { isolationKey: circuitOf(group) } }),
        rejectOnAbort(signal),
      ]);
      if (state === "degraded") setState("ready");
      // blocked or rate-limited at this exit: the next request with this key gets a new circuit
      if (EXIT_REFUSED.has(response.status)) replace(group);
      return response;
    } catch (e) {
      if (!callerSignal?.aborted) {
        replace(group);
        if (state === "ready") setState("degraded", "The last request through Tor failed.");
      }
      throw e; // the caller's own error handling decides, as with any network error
    }
  };

  return {
    mode: "TOR",
    fetch: ((input: string | URL | Request, init?: RequestInit) => send(input, init, opts.isolationKey?.() ?? "shared", timeoutMs)) as typeof fetch,
    fetchAs: (group, deadlineMs) => ((input: string | URL | Request, init?: RequestInit) => send(input, init, group, deadlineMs)) as typeof fetch,
    status,
    route: (url) => routeOf("TOR", url),
    whenReady() {
      if (state === "closed") return Promise.reject(closedError());
      if (state === "idle") start();
      return attempt;
    },
    close() {
      if (state === "closed") return;
      setState("closed");
      clearTimeout(retryTimer);
      client?.close();
      client = null;
    },
  };
}

/** Rejects with the signal's reason once it aborts. */
function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Request fields as TorClient.fetch takes them. Headers become a plain record (names lower-cased). */
function toTorInit(init: RequestInit | undefined): TorFetchInit {
  const out: TorFetchInit = {};
  if (!init) return out;
  if (init.method !== undefined) out.method = init.method;
  if (init.headers !== undefined) {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    out.headers = headers;
  }
  const body = init.body;
  if (body !== undefined && body !== null) {
    if (typeof body !== "string" && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)) {
      throw new TransportError("TOR_UNSUPPORTED_REQUEST", "This request body type is not supported over Tor. Nothing was sent.", false);
    }
    out.body = body;
  }
  if (init.signal) out.signal = init.signal;
  return out;
}

/** An error's name and code only: TorJS messages can name relays or local paths. */
function describe(e: unknown): string {
  if (!(e instanceof Error)) return typeof e;
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" ? `${e.name} (${code})` : e.name;
}

/** The real client: tor-js with its WASM from the installed package, state in `storageDir`. */
async function loadTorJs(storageDir: string): Promise<TorLike> {
  await verifyTorJs();
  const { TorClient, Log, storage } = await import("tor-js/wasm-file");
  mkdirSync(storageDir, { recursive: true });
  restrictToOwner(storageDir); // relay choices are this computer's, like wallet files
  removeInterruptedWrites(storageDir);
  const sink = (level: string, ...args: unknown[]) => {
    if (level === "warn" || level === "error") logger.warn(`tor-js ${level}: ${scrubTorLog(args.map(String).join(" "))}`);
  };
  const client = new TorClient({
    // boundedCache: tor-js reads and writes its ~9,650 cache files all at once, which runs out of file
    // handles on Windows (EMFILE). Outermost, so crashSafe's own temp-file writes are limited too.
    storage: storage.addLocking(boundedCache(crashSafe(new storage.FilesystemStorage(storageDir), storageDir)), TOR_LOCK_NAME),
    log: new Log({ rawLog: sink, rawLogOnce: sink }),
    logLevel: "warn",
  });
  return {
    ready: () =>
      client.ready().catch((e: unknown) => {
        // Arti refuses damaged state for good; clear it so the next attempt (a fresh client) can start.
        // Arti's wording in tor-js 0.4.4 (no error code for it); recheck when the pin moves.
        if (/corrupted data in persistent state/i.test(e instanceof Error ? e.message : String(e))) clearTorState(storageDir);
        throw e;
      }),
    fetch: (url, init) => client.fetch(url, init),
    close: () => client.close(),
  };
}

// ---- Tor state on disk ---------------------------------------------------------------------------
// tor-js writes each value in place (truncate, then write). The sidecar exits as soon as the app goes
// away, and the CLIs exit when done, so a write can be cut off and leave an empty state file, which
// Arti then refuses ("corrupted data in persistent state"). Values are written atomically instead,
// and damage left by an earlier interrupted write is cleared before Tor starts. Delete this section
// once tor-js's FilesystemStorage writes atomically itself (it does not in 0.4.4).

/** A TorJS log line without local paths or network addresses (they can name the user or their guards). */
export function scrubTorLog(text: string): string {
  return text
    .replace(/[^\s"'`,;()]*[\\/][^\s"'`,;()]*/g, "[path]") // any piece with a slash: paths can contain spaces
    .replace(/\[[0-9a-f]*:[0-9a-f:]*\](?::\d+)?/gi, "[addr]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "[addr]");
}

type StorageSimple = Pick<import("tor-js/wasm-file").TorStorage, "get" | "getAll" | "set" | "delete" | "keys">;

/** tor-js's file name for a key (FilesystemStorage mangleKey, which the package does not export). */
export function torFileName(key: string): string {
  let out = "";
  for (const ch of key) {
    const code = ch.charCodeAt(0);
    const plain = (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
    out += plain ? ch : `_${code.toString(16).padStart(code <= 0xff ? 2 : 4, "0")}_`;
  }
  return out;
}

let tmpSeq = 0;

/** `inner` with atomic writes: a temporary file (in a sibling folder) renamed over the old value. */
export function crashSafe(inner: StorageSimple, dir: string): StorageSimple {
  const tmpDir = `${dir}.writing`;
  let ready = false;
  return {
    get: (key) => inner.get(key),
    getAll: (prefix) => inner.getAll(prefix),
    delete: (key) => inner.delete(key),
    keys: (prefix) => inner.keys(prefix),
    async set(key, value) {
      if (!ready || !existsSync(tmpDir)) {
        mkdirSync(tmpDir, { recursive: true });
        restrictToOwner(tmpDir); // same protection as the state folder itself
        ready = true;
      }
      const tmp = join(tmpDir, `${torFileName(key)}.${process.pid}.${tmpSeq++}`);
      await writeFile(tmp, value, "utf8");
      await rename(tmp, join(dir, torFileName(key)));
    },
  };
}

/** A write takes milliseconds: an older temporary file is a leftover, a younger one may be another process's write. */
const STALE_WRITE_MS = 60_000;

/**
 * Empty files are cut-off in-place writes (no stored value is ever empty). Temporary files are removed
 * only once stale: another process (the app while a CLI starts) may be writing to the same folder.
 */
export function removeInterruptedWrites(dir: string, now = Date.now()): void {
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (st.isFile() && st.size === 0) {
        rmSync(path);
        removed++;
      }
    } catch {
      // gone already
    }
  }
  const tmpDir = `${dir}.writing`;
  for (const name of existsSync(tmpDir) ? readdirSync(tmpDir) : []) {
    const path = join(tmpDir, name);
    try {
      if (now - statSync(path).mtimeMs > STALE_WRITE_MS) rmSync(path, { force: true });
    } catch {
      // renamed into place meanwhile
    }
  }
  if (removed) logger.warn(`Tor state: removed ${removed} empty file(s) left by an interrupted write`);
}

/** Clears Arti's own state (guards, circuit timing; "state:" keys). The directory cache stays. */
export function clearTorState(dir: string): void {
  for (const name of readdirSync(dir)) if (name.startsWith(torFileName("state:"))) rmSync(join(dir, name), { force: true });
  logger.warn("Tor state was damaged and has been cleared; Tor chooses its guards again");
}

// ---- one-shot commands (wallet / paws CLIs) -----------------------------------------------------

let cliTransport: RpcTransport | null = null;

/**
 * For commands that run once and exit: the process's one transport, waited on until Tor is ready
 * (progress on stderr; the first start can take a minute or more). Throws if Tor does not come up;
 * nothing is sent in that case.
 */
export async function readyCliTransport(opts: { timeoutMs?: number; progress?: (line: string) => void } = {}): Promise<RpcTransport> {
  const progress = opts.progress ?? ((line: string) => process.stderr.write(`${line}\n`));
  const t0 = Date.now();
  if (!cliTransport) {
    cliTransport = createRpcTransport({ mode: process.env.PAWS_RPC_TRANSPORT });
    progress("Connecting to Tor (remote RPC goes only through Tor; the first start can take a minute)...");
  }
  const t = cliTransport;
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      t.whenReady(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Tor was not ready after ${timeoutMs / 1000} s. Nothing was sent.`)), timeoutMs);
      }),
    ]);
  } catch (e) {
    const status = t.status();
    throw new Error(status.mode === "INVALID" ? status.error : `Could not connect to Tor: ${e instanceof Error ? e.message : String(e)} Nothing was sent.`);
  } finally {
    clearTimeout(timer);
  }
  if (Date.now() - t0 > 500) progress(`Tor ready after ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
  return t;
}

/** Closes the command's transport. True if there was one (TorJS may then keep the process alive: exit explicitly). */
export function closeCliTransport(): boolean {
  if (!cliTransport) return false;
  cliTransport.close();
  cliTransport = null;
  return true;
}

/** Deadline for one service request (the model's own limit is 45 s; fail stuck Tor circuits sooner than 2 min). */
const SERVICE_DEADLINE_MS = 60_000;

/**
 * The bridge's other services (the model and its attestation, search, market data, prices, the judge)
 * on the RPC transport's Tor client: one client, one set of guards and one state folder for the whole
 * bridge. Each service keeps its own circuits (group "svc-<key>"); account groups are HMACs and can't
 * collide. freshCircuit() moves every service key to new circuits, as the separate client did.
 */
export function serviceFetcher(t: RpcTransport): TorFetcher {
  let generation = 0;
  return {
    async fetch(url, { isolationKey = "llm", body, ...init } = {}) {
      await t.whenReady();
      // an OHTTP request body is binary: copied into its own buffer, as RequestInit takes it
      const sent = body === undefined || typeof body === "string" ? body : new Uint8Array(body);
      return t.fetchAs(`svc-${isolationKey}-${generation}`, SERVICE_DEADLINE_MS)(url, { ...init, ...(sent !== undefined ? { body: sent } : {}) });
    },
    freshCircuit() {
      generation++;
    },
    ready: () => t.whenReady(),
    state() {
      const s = t.status().state;
      return s === "ready" || s === "degraded" ? "ready" : s === "closed" ? "closed" : s === "unavailable" ? "failed" : "starting";
    },
    close() {
      // the transport closes with the bridge
    },
  };
}

