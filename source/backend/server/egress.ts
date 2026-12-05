// @pipeline tor
/**
 * The broker's routes for services that are not Ethereum RPC: the model (NEAR and Intel DCAP
 * collateral), web search, market data, prices and the alignment judge API. Every route goes through
 * Tor, each service on its own circuit (its isolation key is the service name, so the providers cannot
 * link one service's requests to another's). Only a judge URL on this computer stays local. One exception, the
 * engineer's decision: when Tor fails, Coinbase's public price ticker is read once over plain HTTPS (`directFallbackHosts`,
 * logged as route "direct-fallback"). It names nothing about the user, but Coinbase then sees this computer's IP.
 *
 * Each route reaches only its fixed hosts, refuses redirects, and records one egress entry per request:
 * service, route, time and outcome. Never the URL path, the payload, headers or the API key.
 */
import { EXIT_REFUSED, type TorFetcher, type TorRequestInit } from "../src/llm/tor";

export interface EgressEntry {
  service: string;
  route: string;
  elapsedMs: number;
  outcome: string;
}

/** Recent entries kept per service, so a busy poller never pushes another service's entries out. */
const PER_SERVICE = 32;

export function createEgressLog() {
  const recent = new Map<string, EgressEntry[]>();
  const totals = new Map<string, number>();
  return {
    record(entry: EgressEntry) {
      const list = recent.get(entry.service) ?? [];
      if (list.length === PER_SERVICE) list.shift();
      list.push(entry);
      recent.set(entry.service, list);
      const key = `${entry.service} | ${entry.route} | ${entry.outcome}`;
      totals.set(key, (totals.get(key) ?? 0) + 1);
    },
    /** The recent entries of every service. */
    entries: () => [...recent.values()].flat(),
    /** Every request since the bridge started, counted by "service | route | outcome". */
    totals: () => Object.fromEntries(totals),
  };
}
export type EgressLog = ReturnType<typeof createEgressLog>;

export interface Route {
  /** Also the service's Tor isolation key. */
  service: string;
  /** Host names (no port) this service may reach. */
  hosts: ReadonlySet<string>;
  /** "https:" for every route except a loopback judge URL ("http:" allowed there). */
  protocol: string;
  route: "tor" | "direct-local";
  /**
   * Hosts of this route that may be reached over plain HTTPS when Tor fails for a read: one direct attempt after both
   * Tor attempts, logged as route "direct-fallback". The engineer's decision for public price data only
   * (DECISION(price-direct-fallback)): the request names nothing about the user, but the provider sees this IP.
   */
  directFallbackHosts?: ReadonlySet<string>;
}

/** The URL if it is on the route; else throws without echoing the URL. */
export function onRoute(raw: string, r: Route): URL {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.protocol !== r.protocol || url.username || url.password || !r.hosts.has(url.hostname)) {
    throw new Error(`The ${r.service} destination is outside the wallet network.`);
  }
  return url;
}

async function timed(log: EgressLog, r: Route, send: () => Promise<Response>, route: string = r.route): Promise<Response> {
  const start = Date.now();
  let outcome = "error";
  try {
    const response = await send();
    if (response.status >= 300 && response.status < 400) {
      outcome = "redirect_refused";
      throw new Error(`${r.service} redirects are refused.`);
    }
    outcome = response.ok ? "response" : "http_error";
    return response;
  } finally {
    log.record({ service: r.service, route, elapsedMs: Date.now() - start, outcome });
  }
}

/** The model's Tor fetcher, held to the route: its hosts only, no redirects, logged. */
export function routedTor(r: Route, log: EgressLog, tor: TorFetcher): TorFetcher {
  return {
    fetch: async (url, init) => {
      onRoute(url, r);
      return timed(log, r, () => tor.fetch(url, init));
    },
    freshCircuit: () => tor.freshCircuit(),
    ready: () => tor.ready(),
    state: () => tor.state(),
    close: () => tor.close(),
  };
}

/**
 * A standard `fetch` for a service module (search, market, prices, judge): through `tor` on the
 * service's own circuit, held to the route. `local` is used instead only for a "direct-local" route.
 */
export function routedFetch(r: Route, log: EgressLog, tor: TorFetcher, local: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input, init) => {
    if (typeof input !== "string" && !(input instanceof URL)) throw new TypeError(`${r.service} takes a URL, not a Request.`);
    const url = String(input);
    const target = onRoute(url, r);
    if (r.route === "direct-local") return timed(log, r, () => local(url, { ...init, redirect: "manual" }));
    const send = () => timed(log, r, () => tor.fetch(url, { ...torInit(init), isolationKey: r.service }));
    // A read (GET) that fails on the way, or that this exit is refused for, is sent once more: the Tor
    // fetcher has already moved this service to a new circuit. Other requests aren't repeated.
    if (torInit(init).method !== "GET") return send();
    const refusedRedirect = (e: unknown) => e instanceof Error && /redirects are refused/.test(e.message);
    // When both Tor attempts fail, a host the route allows goes direct once, with its own timeout (the caller's may
    // have run out on a stalled circuit) and the same generic User-Agent; a caller's own cancel is never overridden.
    const direct = r.directFallbackHosts?.has(target.hostname)
      ? () =>
          timed(
            log,
            r,
            () => {
              const { headers } = torInit(init);
              return local(url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
            },
            "direct-fallback",
          )
      : null;
    const cancelled = () => init?.signal?.aborted === true && !(init.signal.reason instanceof DOMException && init.signal.reason.name === "TimeoutError");
    try {
      const response = await send();
      if (!EXIT_REFUSED.has(response.status)) return response;
    } catch (e) {
      if (refusedRedirect(e) || cancelled()) throw e;
      if (init?.signal?.aborted) {
        if (direct) return direct();
        throw e;
      }
    }
    if (!direct) return send();
    try {
      const response = await send();
      if (!EXIT_REFUSED.has(response.status)) return response;
    } catch (e) {
      if (refusedRedirect(e) || cancelled()) throw e;
    }
    return direct();
  };
}

/** RequestInit as the Tor fetcher takes it: GET or POST, string body, headers as a record. */
function torInit(init: RequestInit | undefined): TorRequestInit {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "POST") throw new TypeError(`${method} is not supported over Tor.`);
  if (init?.body !== undefined && init.body !== null && typeof init.body !== "string") throw new TypeError("Only string bodies are supported over Tor.");
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, name) => {
    headers[name] = value;
  });
  // Some services (Coinbase) refuse a request with no User-Agent, and the Tor fetcher on the phone sends none:
  // the generic Tor Browser one, the same for every user, names no app or device.
  if (!headers["user-agent"]) headers["user-agent"] = "Mozilla/5.0 (Windows NT 10.0; rv:128.0) Gecko/20100101 Firefox/128.0";
  return {
    method,
    headers,
    ...(typeof init?.body === "string" ? { body: init.body } : {}),
    ...(init?.signal ? { signal: init.signal } : {}),
  };
}
