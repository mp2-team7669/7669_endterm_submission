// @pipeline routstr-node
/**
 * Every connection of the Routstr route leaves this computer through the route's Tor (routstrTor.ts), to the node's
 * host only. Port of the prototype's client/tor-gate.ts. Node only.
 *
 *   torTunnel  a raw TCP tunnel to host:port through Tor's CONNECT port, on a circuit group (X-Tor-Stream-Isolation);
 *   torGet     one HTTPS GET through such a tunnel (the node's offer, a reply's signature), certificate checked as usual;
 *   torTls     such a tunnel with its TLS handshake done ahead, for a torGet that follows (a reply's signature);
 *   openGate   a local CONNECT proxy for the driver: forwards only to the allowed host:port, through Tor, and records
 *              every stream, so a call can show that nothing went anywhere else.
 *
 * Nothing here falls back to a direct connection: if Tor is down, the call fails. Each stream is recorded in the
 * egress log (service, route, time, outcome; never the URL path, the payload or the credential).
 */
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

/** One egress log entry (server/egress.ts EgressEntry). */
export interface EgressRecord {
  service: string;
  route: string;
  elapsedMs: number;
  outcome: string;
}
export type RecordEgress = (e: EgressRecord) => void;

export const ROUTSTR_SERVICE = "routstr";

/**
 * A raw tunnel to host:port through Tor's CONNECT port. Streams with different `isolation` values never share a
 * circuit (Tor's IsolateSOCKSAuth, on by default, reads X-Tor-Stream-Isolation on an HTTPTunnelPort). Tor answers
 * 502/504 when an exit could not open the stream; nothing was sent yet, so that is tried again (Tor picks another
 * path), at most 3 times.
 */
export async function torTunnel(proxy: URL, host: string, port: number, isolation: string, timeoutMs = 60_000): Promise<Socket> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await tunnelOnce(proxy, host, port, isolation, timeoutMs);
    } catch (e) {
      if (attempt >= 3 || !(e instanceof Error) || !/\(HTTP 50[24]\)/.test(e.message)) throw e;
    }
  }
}

function tunnelOnce(proxy: URL, host: string, port: number, isolation: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const target = `${host}:${port}`;
    const req = httpRequest({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: "CONNECT",
      path: target,
      headers: { host: target, "X-Tor-Stream-Isolation": isolation },
      timeout: timeoutMs,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Tor could not reach the node (HTTP ${res.statusCode})`));
        return;
      }
      resolve(socket);
    });
    req.on("timeout", () => req.destroy(new Error(`Tor took over ${timeoutMs / 1000} s to reach the node`)));
    req.on("error", (e: NodeJS.ErrnoException) => reject(new Error(e.code === "ECONNREFUSED" ? "the route's Tor is not running" : `Tor dropped the connection (${e.code ?? e.name})`)));
    req.end();
  });
}

/**
 * A TLS session to the URL's host through Tor, its handshake done (the certificate checked as for any HTTPS request),
 * for a torGet that follows: the stream and the handshake (~2 round trips over Tor) are paid while something else
 * runs. Recorded in the egress log like any stream.
 */
export async function torTls(proxy: URL, url: string, isolation: string, record: RecordEgress, timeoutMs = 60_000): Promise<TLSSocket> {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("only https through Tor");
  const t0 = Date.now();
  const done = (outcome: string) => record({ service: ROUTSTR_SERVICE, route: "tor", elapsedMs: Date.now() - t0, outcome });
  let raw: Socket;
  try {
    raw = await torTunnel(proxy, u.hostname, Number(u.port || 443), isolation, timeoutMs);
  } catch (e) {
    done("tor_error");
    throw e;
  }
  const tlsSock = tlsConnect({ socket: raw, servername: u.hostname });
  // Kept for the socket's whole life: an error after the handshake (the server closing it) must never go unhandled.
  tlsSock.on("error", () => tlsSock.destroy());
  tlsSock.once("close", () => raw.destroy());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => tlsSock.destroy(new Error("the TLS handshake through Tor timed out")), timeoutMs);
    tlsSock.once("secureConnect", () => {
      clearTimeout(timer);
      done("tls_ready");
      resolve(tlsSock);
    });
    tlsSock.once("close", () => {
      clearTimeout(timer);
      done("error");
      reject(new Error("the TLS handshake through Tor failed"));
    });
  });
}

/** One HTTPS GET through Tor; the server's certificate is checked against the URL's host as for any HTTPS request.
 *  `ready`: a session from torTls to the same host, used when it is still open, else a new tunnel. */
export async function torGet(proxy: URL, url: string, isolation: string, record: RecordEgress, timeoutMs = 60_000, post?: string, ready?: TLSSocket | null): Promise<{ status: number; body: string }> {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("only https through Tor");
  const port = Number(u.port || 443);
  const t0 = Date.now();
  const done = (outcome: string) => record({ service: ROUTSTR_SERVICE, route: "tor", elapsedMs: Date.now() - t0, outcome });
  let raw: Socket | null = null;
  let tlsSock: TLSSocket;
  if (ready && !ready.destroyed && ready.writable && ready.servername === u.hostname) tlsSock = ready;
  else {
    ready?.destroy();
    try {
      raw = await torTunnel(proxy, u.hostname, port, isolation, timeoutMs);
    } catch (e) {
      done("tor_error");
      throw e;
    }
    tlsSock = tlsConnect({ socket: raw, servername: u.hostname });
  }
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: u.hostname,
        port,
        path: u.pathname + u.search,
        method: post === undefined ? "GET" : "POST",
        // No `agent`: only then does Node use createConnection (`agent: false` opens its own direct socket).
        timeout: timeoutMs,
        headers: {
          accept: "application/json",
          "user-agent": "paws",
          connection: "close",
          ...(post === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(post)) }),
        },
        createConnection: () => tlsSock,
      },
      (res) => {
        // The answer must have come over our Tor socket, never any other.
        if (res.socket !== tlsSock) {
          res.destroy();
          tlsSock.destroy();
          done("refused");
          reject(new Error("internal: a reply did not arrive over the Tor tunnel"));
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => {
          done(`http_${res.statusCode ?? 0}`);
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("a request through Tor timed out")));
    req.on("error", (e) => {
      tlsSock.destroy();
      raw?.destroy();
      done("error");
      reject(e);
    });
    req.end(post);
  });
}

export interface GateStats {
  forwarded: number;
  refused: number;
  bytesUp: number;
  bytesDown: number;
}

export interface Gate {
  /** The proxy URL to give the driver (HTTPS_PROXY). */
  url: string;
  stats: GateStats;
  close(): Promise<void>;
}

/**
 * A local CONNECT proxy that forwards only to `allowed` ("host:443") through Tor, on `isolation`'s circuits. Plain
 * proxy requests and any other target are refused.
 */
export function openGate(proxy: URL, allowed: string, isolation: string, record: RecordEgress): Promise<Gate> {
  const want = allowed.toLowerCase();
  const stats: GateStats = { forwarded: 0, refused: 0, bytesUp: 0, bytesDown: 0 };
  const live = new Set<Socket>();
  const track = (s: Socket) => {
    live.add(s);
    s.on("close", () => live.delete(s));
  };
  const refuse = (t0: number) => {
    stats.refused++;
    record({ service: ROUTSTR_SERVICE, route: "tor", elapsedMs: Date.now() - t0, outcome: "refused" });
  };
  const srv = createServer((_req, res) => {
    refuse(Date.now());
    res.writeHead(403).end();
  });
  srv.on("connect", async (req, client: Socket, head: Buffer) => {
    const t0 = Date.now();
    track(client);
    const target = String(req.url ?? "").toLowerCase();
    if (target !== want) {
      refuse(t0);
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const cut = target.lastIndexOf(":");
    let up: Socket;
    try {
      up = await torTunnel(proxy, target.slice(0, cut), Number(target.slice(cut + 1)), isolation);
    } catch {
      record({ service: ROUTSTR_SERVICE, route: "tor", elapsedMs: Date.now() - t0, outcome: "tor_error" });
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    track(up);
    stats.forwarded++;
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) up.write(head);
    client.on("data", (d: Buffer) => (stats.bytesUp += d.length));
    up.on("data", (d: Buffer) => (stats.bytesDown += d.length));
    up.on("close", () => record({ service: ROUTSTR_SERVICE, route: "tor", elapsedMs: Date.now() - t0, outcome: "stream_closed" }));
    client.on("error", () => up.destroy());
    up.on("error", () => client.destroy());
    client.pipe(up);
    up.pipe(client);
  });
  return new Promise((resolve, reject) => {
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = address && typeof address === "object" ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        stats,
        close: () =>
          new Promise<void>((ok) => {
            for (const s of live) s.destroy();
            srv.close(() => ok());
          }),
      });
    });
  });
}
