// @pipeline tor
/**
 * The RPC transport from the terminal (server/rpcTransport.ts). Remote Ethereum RPC goes only through
 * Tor; a localhost endpoint (HELIOS / LOCAL modes) stays on this computer. Reads the same environment
 * as the app's Node sidecar: SEPOLIA_RPC_URL / HELIOS_RPC_URL / LOCAL_RPC_URL, and PAWS_RPC_TRANSPORT
 * (unset or TOR; DIRECT was removed and, like any other value, refuses every request).
 *
 *   pnpm transport [status]   transport, Tor state and where each RPC endpoint goes. Connects to nothing.
 *   pnpm transport check      starts Tor as the app does (same Tor state folder) and makes read-only
 *                             Sepolia calls through it: eth_chainId (must be 11155111) and
 *                             eth_blockNumber, with the fetch client and with viem. Also shows a
 *                             request refused while Tor starts, a localhost request staying on this
 *                             computer (to a throwaway local stub), asks check.torproject.org whether
 *                             the exit is a Tor relay, and counts direct requests to remote hosts (must
 *                             be 0; one would be blocked). Nothing is signed or broadcast.
 *
 * JSON on stdout, progress on stderr. URLs are shown as scheme://host/… only (no path, query or
 * credentials). Exit codes: 0 ok, 1 failed or error.
 *
 * A running app's sidecar prints its own transport state to the terminal `pnpm dev` runs in
 * ("[paws] RPC transport TOR: ready after 9.1 s").
 */
import { createServer } from "node:http";
import { redactRpcUrl, redactSecrets } from "../src/chain/endpoint";
import { createRpcClient } from "../src/chain/rpc";
import { makeClient, rpcUrl } from "../src/swap/network";
import { createRpcTransport, defaultTorStorageDir, parseTransportMode, routeOf, type Route, type TorLike, type TransportStatus } from "../server/rpcTransport";

const EXPECTED_CHAIN_ID = "0xaa36a7"; // Sepolia, 11155111
const TOR_READY_TIMEOUT_MS = 5 * 60_000;
const NOT_COVERED = ["Tavily web search (not Ethereum RPC)", "Coinbase price socket (not Ethereum RPC)", "Helios's own upstream traffic"];

const HELP = `PAWS RPC transport (remote Ethereum RPC goes only through Tor)

  pnpm transport [status]     Transport, Tor state and where each RPC endpoint goes. Connects to nothing.
  pnpm transport check        Start Tor and make read-only Sepolia calls through it.

  pnpm dev                    runs the app; its sidecar starts Tor and prints its state in that terminal

JSON on stdout, progress on stderr. Exit codes: 0 ok, 1 failed or error.`;

export interface EndpointReport {
  use: string;
  /** scheme://host/… only. */
  url: string;
  route: Route;
}

function endpoints(env: NodeJS.ProcessEnv): EndpointReport[] {
  const mode = parseTransportMode(env.PAWS_RPC_TRANSPORT).mode;
  const list: [string, string][] = [
    ["SEPOLIA mode (default), scheduled payments, incoming-payment monitor", rpcUrl("SEPOLIA", env)],
    ["HELIOS mode", rpcUrl("HELIOS", env)],
    ["LOCAL mode", rpcUrl("LOCAL", env)],
  ];
  return list.map(([use, url]) => ({ use, url: redactRpcUrl(url), route: routeOf(mode, url) }));
}

/** `pnpm transport status`: this shell's settings, no network. */
export function transportStatus(env: NodeJS.ProcessEnv = process.env) {
  const parsed = parseTransportMode(env.PAWS_RPC_TRANSPORT);
  const list = endpoints(env);
  const remote = list.filter((e) => e.route !== "direct-local");
  const local = list.filter((e) => e.route === "direct-local");
  return {
    transport: parsed.mode,
    ...(parsed.mode === "INVALID" ? { error: parsed.error } : {}),
    tor: { state: parsed.mode === "TOR" ? "not started (status starts nothing; run `pnpm transport check`)" : "unavailable", ready: false },
    remoteRpcViaTor: parsed.mode === "TOR" && remote.length > 0 && remote.every((e) => e.route === "tor"),
    localhostException: {
      rule: "localhost endpoints (localhost, 127.0.0.1, ::1) never leave this computer and are not sent through Tor",
      endpoints: local.map((e) => e.url),
    },
    endpoints: list,
    notCovered: NOT_COVERED,
    note: "A running app prints its own transport state in the terminal where `pnpm dev` runs.",
  };
}

/** One read-only call; the outcome without anything secret from the endpoint. */
async function timed(label: string, endpoint: string, run: () => Promise<unknown>) {
  const t0 = performance.now();
  try {
    const result = await run();
    return { call: label, ok: true, result: typeof result === "bigint" ? result.toString() : result, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    const message = redactSecrets(e instanceof Error ? e.message : String(e), endpoint);
    return { call: label, ok: false, error: message, ms: Math.round(performance.now() - t0) };
  }
}

/** A throwaway JSON-RPC stub on 127.0.0.1, to show where a localhost request goes. */
async function localStub() {
  let hits = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits++;
      const { id } = JSON.parse(body || "{}") as { id?: number };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: id ?? 1, result: EXPECTED_CHAIN_ID }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  return { url, hits: () => hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export interface CheckOptions {
  env?: NodeJS.ProcessEnv;
  /** Tests pass a fake Tor client. */
  createTor?: () => Promise<TorLike>;
  /** Where TorJS keeps its state; default the app's folder (defaultTorStorageDir). */
  storageDir?: string;
  readyTimeoutMs?: number;
  progress?: (line: string) => void;
}

/** `pnpm transport check`: read-only calls through Tor. */
export async function transportCheck(opts: CheckOptions = {}) {
  const env = opts.env ?? process.env;
  const progress = opts.progress ?? ((line: string) => process.stderr.write(`${line}\n`));
  const sepoliaUrl = rpcUrl("SEPOLIA", env);
  const base = transportStatus(env);

  // Count, and block, direct requests to remote hosts while the check runs. There must be none.
  const realFetch = globalThis.fetch;
  let directRemote = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    if (routeOf("TOR", target) !== "direct-local") {
      directRemote++;
      throw new Error("direct request to a remote host blocked by `pnpm transport check`");
    }
    return realFetch(input, init);
  }) as typeof fetch;

  const t0 = Date.now();
  const transport = createRpcTransport({
    mode: env.PAWS_RPC_TRANSPORT,
    storageDir: opts.storageDir ?? defaultTorStorageDir(env),
    ...(opts.createTor ? { createTor: opts.createTor } : {}),
    onStateChange: (s) => progress(`Tor ${s.state}${s.error ? ` (${s.error})` : ""} after ${((Date.now() - t0) / 1000).toFixed(1)} s`),
  });
  const stub = await localStub();
  const rpc = (url: string) => createRpcClient(url, { fetch: transport.fetch, timeoutMs: 60_000 });
  const first: TransportStatus = transport.status();
  const report: Record<string, unknown> = {};
  let ok = transport.mode === "TOR";

  try {
    progress(transport.mode === "TOR" ? "Starting Tor (seconds to a few minutes)..." : `Refusing every request: ${base.error ?? ""}`);

    const early = await timed("eth_chainId while Tor is starting", sepoliaUrl, () => rpc(sepoliaUrl).request("eth_chainId"));
    report.whileStarting = { state: first.state, request: early, refused: !early.ok };
    if (early.ok) ok = false; // nothing may get through before Tor is ready

    const localEarly = await timed("eth_chainId to a localhost stub while Tor is starting", stub.url, () => rpc(stub.url).request("eth_chainId"));
    report.localhost = { route: transport.route(stub.url), request: localEarly, reachedLocalStub: stub.hits() > 0 };
    if (transport.mode === "TOR" && (!localEarly.ok || stub.hits() === 0)) ok = false;

    let readyError: string | null = null;
    const timeoutMs = opts.readyTimeoutMs ?? TOR_READY_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      transport.whenReady(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Tor not ready after ${timeoutMs / 1000} s`)), timeoutMs);
      }),
    ]).catch((e: unknown) => (readyError = e instanceof Error ? e.message : String(e)));
    clearTimeout(timer);
    const now = transport.status();
    report.tor = { ...now, ready: now.state === "ready", seconds: Number(((Date.now() - t0) / 1000).toFixed(1)) };

    if (readyError !== null) {
      ok = false;
      // Tor failed: a request is refused, never sent directly
      const refused = await timed("eth_chainId after Tor failed", sepoliaUrl, () => rpc(sepoliaUrl).request("eth_chainId"));
      report.afterFailure = { reason: readyError, request: refused, refused: !refused.ok };
    } else {
      const calls = [
        await timed("eth_chainId (fetch client: sendRpc / scheduledRpc)", sepoliaUrl, () => rpc(sepoliaUrl).request("eth_chainId")),
        await timed("eth_blockNumber (fetch client)", sepoliaUrl, () => rpc(sepoliaUrl).request("eth_blockNumber")),
        await timed("eth_chainId (viem client)", sepoliaUrl, async () => `0x${(await makeClient("SEPOLIA", { fetchFn: transport.fetch }).getChainId()).toString(16)}`),
        await timed("eth_blockNumber (viem client)", sepoliaUrl, async () => `0x${(await makeClient("SEPOLIA", { fetchFn: transport.fetch }).getBlockNumber()).toString(16)}`),
      ];
      const chainIdOk = calls[0]!.result === EXPECTED_CHAIN_ID && calls[2]!.result === EXPECTED_CHAIN_ID;
      report.sepolia = { url: redactRpcUrl(sepoliaUrl), route: transport.route(sepoliaUrl), chainId: chainIdOk ? 11155111 : null, calls };
      if (!calls.every((c) => c.ok) || !chainIdOk) ok = false;

      const exit = await timed("check.torproject.org", "https://check.torproject.org", async () => {
        const res = await transport.fetch("https://check.torproject.org/api/ip", { signal: AbortSignal.timeout(60_000) });
        return ((await res.json()) as { IsTor?: boolean }).IsTor === true;
      });
      report.torExit = { isTor: exit.ok && exit.result === true, ms: exit.ms, ...(exit.ok ? {} : { error: exit.error }) };
      if (!(exit.ok && exit.result === true)) ok = false;
    }
  } finally {
    transport.close();
    await stub.close();
    globalThis.fetch = realFetch;
  }

  if (directRemote > 0) ok = false;
  return { ok, ...base, tor: report.tor ?? base.tor, check: report, directRemoteRequests: directRemote };
}

export async function runTransportCli(argv: string[]): Promise<number> {
  const [command = "status", ...rest] = argv;
  if (rest.length || !["status", "check", "help", "--help", "-h"].includes(command)) {
    process.stderr.write(`${HELP}\n`);
    return 1;
  }
  if (command !== "status" && command !== "check") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const result = command === "status" ? transportStatus() : await transportCheck();
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return command === "check" && !(result as { ok: boolean }).ok ? 1 : 0;
}

if (process.argv[1] && /transport\.ts$/.test(process.argv[1])) {
  runTransportCli(process.argv.slice(2)).then(
    (code) => process.exit(code), // TorJS can hold sockets open; the check is over
    (e: unknown) => {
      process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
