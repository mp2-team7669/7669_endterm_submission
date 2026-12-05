/**
 * The one place that talks to an Ethereum JSON-RPC node.
 *
 * Every other file in chain/ and tx/ receives an RpcClient and calls rpc.request(method, params),
 * so tests can pass a fake client and the real transport can change without touching them.
 *
 * TODO(rpc-owner): this is a ROUGH placeholder so the pipeline can run. The RPC teammate owns the
 * real version. Missing today:
 *   - retry with exponential backoff, and rate-limit (HTTP 429 / provider error) handling
 *   - JSON-RPC batch requests (several calls in one HTTP request)
 *   - the user's own RPC URL from settings (and an optional second RPC to cross-check balances)
 *   - (network privacy: remote requests go only through Tor, server/rpcTransport.ts; the provider
 *     still sees the addresses queried. No OHTTP relay.)
 *   - WebSocket transport (eth_subscribe "newHeads") so blockPoller.ts can stop polling
 *   - CSP: tauri.conf.json connect-src currently allows only the placeholder https://YOUR-RPC-HOST,
 *     so inside the desktop app every fetch from this file is blocked until the real host is added.
 *     (Node, the CLI and tests are unaffected.)
 * Keep the RpcClient interface and isRangeTooLargeError() stable: logs.ts depends on both.
 */

/** Anything that can send a JSON-RPC request and return its `result`. */
export interface RpcClient {
  request<T = unknown>(method: string, params?: unknown[]): Promise<T>;
}

/** An error returned by the node (JSON-RPC `error` object) or by the HTTP layer. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/**
 * True when the RPC refused an eth_getLogs call because the block range or result was too big.
 * logs.ts halves the range and retries when this is true.
 *
 * TODO(rpc-owner): providers word this differently; this keyword match is a rough guess. Replace it
 * with per-provider codes once we know which providers we support.
 */
export function isRangeTooLargeError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  const code = e instanceof RpcError ? e.code : undefined;
  return (
    code === -32005 ||
    /block range|range (is )?too (large|wide)|too many (results|logs)|limit exceeded|exceed|10000|query returned more than/i.test(
      msg,
    )
  );
}

let nextId = 1;

/** Hosts that are this computer: requests to them never leave it. */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Without a transport, a remote endpoint is refused: PAWS sends remote RPC only through Tor. */
async function refuseRemote(): Promise<Response> {
  throw new Error("remote RPC goes only through Tor, and this client was given no Tor transport. Nothing was sent.");
}

function shouldFallback(e: unknown): boolean {
  if (!(e instanceof RpcError)) return true;
  if (e.message.startsWith("RPC HTTP ") || e.message.startsWith("RPC request ") || e.message.startsWith("RPC returned no result")) {
    return true;
  }
  if (e.code === -32601) return true;
  return /unsupported method|method not (available|found|supported)|usage limit|rate limit|too many requests|upgrade your subscription|no receipts/i.test(
    e.message,
  );
}

async function requestOne<T>(
  rpcUrl: string,
  method: string,
  params: unknown[],
  timeoutMs: number,
  customFetch?: typeof fetch,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const send = customFetch ?? (isLoopbackUrl(rpcUrl) ? fetch : refuseRemote);
  try {
    const res = await send(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) throw new RpcError(`RPC HTTP ${res.status} for ${method}`, res.status);
    const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string; data?: unknown } };
    if (body.error) throw new RpcError(body.error.message ?? `RPC error in ${method}`, body.error.code, body.error.data);
    if (!("result" in body)) throw new RpcError(`RPC returned no result for ${method}`);
    return body.result as T;
  } catch (e) {
    if (e instanceof RpcError) throw e;
    const reason = controller.signal.aborted ? `timed out after ${timeoutMs} ms` : e instanceof Error ? e.message : String(e);
    throw new RpcError(`RPC request ${method} failed: ${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Creates a minimal JSON-RPC client over fetch(). Accepts a single URL or an ordered list of
 * [primary, ...fallbacks] URLs.
 * TODO(rpc-owner): rough version, see the file header for everything it doesn't do yet.
 *
 * `fetch` is how the request travels: the Tor transport (server/rpcTransport.ts) for anything
 * remote. Without it, only an endpoint on this computer (localhost) can be reached, with the global
 * fetch; a remote endpoint is refused before anything is sent.
 */
export function createRpcClient(
  rpcUrl: string | readonly string[],
  opts: { timeoutMs?: number; fetch?: typeof fetch | undefined } = {},
): RpcClient {
  const timeoutMs = opts.timeoutMs ?? 15_000; // TODO(rpc-owner): rough timeout
  const urls = Array.isArray(rpcUrl) ? rpcUrl : [rpcUrl];
  if (urls.length === 0) throw new Error("createRpcClient requires at least one RPC URL.");
  return {
    async request<T>(method: string, params: unknown[] = []): Promise<T> {
      let lastError: unknown;
      for (let i = 0; i < urls.length; i++) {
        try {
          return await requestOne<T>(urls[i]!, method, params, timeoutMs, opts.fetch);
        } catch (e) {
          lastError = e;
          if (i === urls.length - 1 || !shouldFallback(e)) throw e;
        }
      }
      throw lastError;
    },
  };
}
