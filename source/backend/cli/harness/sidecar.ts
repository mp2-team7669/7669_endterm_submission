/**
 * The Node sidecar (server/bridge.ts) as the app runs it, spoken to over stdin/stdout JSON lines,
 * exactly like Rust's backend_call. The harness CLI drives the same process the app uses, so the
 * security team tests the app's own paths (wallet unlock, send/swap prepare-sign-broadcast,
 * Prompt Guard, alignment, NEAR over Tor).
 */
import type { LocalData } from "./storage";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const BACKEND_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export class SidecarError extends Error {
  override name = "SidecarError";
}

export interface SidecarOptions {
  /** Extra environment for the sidecar (PAWS_SECURITY for ablation, PAWS_SECURITY_CONFIG). */
  env?: Record<string, string>;
  /** Show the sidecar's own log lines (stderr). Off by default: Tor and model loading are chatty. */
  verbose?: boolean;
}

/**
 * Bridge methods that read or write the chain. Remote RPC goes only through Tor, and the sidecar's
 * transport refuses (sends nothing) until Tor is ready, so these wait for it first.
 */
const CHAIN_METHODS = new Set([
  "balances",
  "rpc.read",
  "tx.state",
  "send.prepare",
  "send.broadcast",
  "internal.swap.unsigned",
  "send.status",
  "swap.quote",
  "swap.prepare",
  "swap.simulate",
  "swap.broadcast",
  "swap.atomicStatus",
  "batch.broadcast",
]);
const TOR_WAIT_MS = 5 * 60_000; // as readyCliTransport (pnpm wallet)

interface TransportView {
  mode: string;
  state: string;
  error?: string;
  selectedRpcViaTor: boolean;
}

export class Sidecar {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  private nextId = 1;
  private closed = false;
  /** Tor readiness of the chain transport each side owns: paws-storage's bridge ("core") and this sidecar's ("own"). */
  private readonly ready: Partial<Record<"core" | "own", Promise<void>>> = {};
  private walletCore?: Pick<LocalData, "call">;

  useWalletCore(walletCore: Pick<LocalData, "call">): void {
    this.walletCore = walletCore;
  }

  constructor(opts: SidecarOptions = {}) {
    this.child = spawn(process.execPath, ["--import", "tsx", "server/bridge.ts"], {
      cwd: BACKEND_DIR,
      // Exclude the legacy script PIN from the sidecar environment.
      env: Object.fromEntries(Object.entries({ ...process.env, PAWS_BROKER_START_IDLE: "1", ...opts.env }).filter(([k]) => k !== "PAWS_OWS_PASSPHRASE")),
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        return; // not a protocol line (the bridge keeps stdout for protocol only; be lenient anyway)
      }
      if (typeof msg.id !== "number") return; // events without an id
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (!p) return;
      if (msg.ok === true) p.ok(msg.result);
      else p.fail(new SidecarError(typeof msg.error === "string" ? msg.error : JSON.stringify(msg.error)));
    });
    if (opts.verbose) this.child.stderr.on("data", (d: Buffer) => process.stderr.write(`[sidecar] ${d.toString()}`));
    else this.child.stderr.resume();
    this.child.on("exit", () => {
      this.closed = true;
      for (const p of this.pending.values()) p.fail(new SidecarError("the sidecar stopped"));
      this.pending.clear();
    });
  }

  async call<T = unknown>(method: string, params: object = {}): Promise<T> {
    const walletNetwork = CHAIN_METHODS.has(method) || method === "network.resolveEns"
      || method === "swap.prepare" || method === "status" || /^internal\.(send|swap)\./.test(method);
    if (this.walletCore && walletNetwork) {
      if (method !== "status") await this.rpcReady();
      const core = this.walletCore;
      const route = method === "rpc.read" ? "network.read" : method;
      return core.call<T>("wallet.network", { method: route, payload: params });
    }
    // internal.network.read always runs here (the zkAPI pin checks, `zkapi check`): this bridge's own Tor must be up.
    if (CHAIN_METHODS.has(method) || method === "internal.network.read") await this.torReady("own");
    return this.send<T>(method, params);
  }

  /**
   * Resolves once the sidecar's RPC endpoint is reachable: Tor is up (the bridge starts it at launch),
   * or the endpoint is on this computer. Progress goes to stderr; the first start can take a minute.
   * A failure is not kept: Tor retries in the background, so the next chain call waits again.
   */
  rpcReady(): Promise<void> {
    return this.torReady(this.walletCore ? "core" : "own");
  }

  private torReady(side: "core" | "own"): Promise<void> {
    const core = this.walletCore;
    const health =
      side === "core" && core
        ? () => core.call<{ transport: TransportView }>("wallet.network", { method: "network.health" })
        : () => this.send<{ transport: TransportView }>("status");
    return (this.ready[side] ??= waitForTor(health).catch((e: unknown) => {
      delete this.ready[side];
      throw e;
    }));
  }

  private send<T>(method: string, params: object = {}): Promise<T> {
    if (this.closed) return Promise.reject(new SidecarError("the sidecar stopped"));
    const id = this.nextId++;
    return new Promise<T>((ok, fail) => {
      this.pending.set(id, { ok: ok as (v: unknown) => void, fail });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  /** Finishes running calls, then exits (closing stdin is how the app says goodbye). */
  /** A crash, for `zkapi check --crash`: no exit handler runs, so nothing the route held in memory is saved. */
  kill(): void {
    this.child.kill("SIGKILL");
  }

  stop(): void {
    if (this.closed) return;
    this.child.stdin.end();
    setTimeout(() => this.child.kill(), 5_000).unref();
  }
}

/**
 * Resolves once remote RPC can go out: Tor is ready (or degraded), or the endpoint is on this computer.
 * `health` reads the transport's state. Progress goes to stderr; the first start can take a minute.
 */
export async function waitForTor(health: () => Promise<{ transport: TransportView }>): Promise<void> {
  const t0 = Date.now();
  let waiting = false;
  for (;;) {
    const t = (await health()).transport;
    if (t.mode === "INVALID") throw new SidecarError(t.error ?? "PAWS_RPC_TRANSPORT is invalid. Nothing was sent.");
    if (!t.selectedRpcViaTor || t.state === "ready" || t.state === "degraded") break;
    if (t.state === "closed") throw new SidecarError("The Tor client is closed. Nothing was sent.");
    if (Date.now() - t0 > TOR_WAIT_MS) {
      throw new SidecarError(`Tor was not ready after ${TOR_WAIT_MS / 1000} s${t.error ? ` (${t.error})` : ""}. Nothing was sent.`);
    }
    if (!waiting) process.stderr.write("Connecting to Tor (remote RPC goes only through Tor; the first start can take a minute)...\n");
    waiting = true;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  if (waiting) process.stderr.write(`Tor ready after ${((Date.now() - t0) / 1000).toFixed(1)} s.\n`);
}
