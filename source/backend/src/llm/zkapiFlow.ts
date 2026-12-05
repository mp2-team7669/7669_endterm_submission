// @pipeline zkapi-payment
/**
 * Before an LLM call on the Routstr node route: settle what closed, then make sure the next connection is paid by a
 * zkAPI proof (ZKRoutstr protocol v1 §4 and §7). The one orchestration of the app and the terminal:
 *   - the note's operations (status, prove, record, settle, forget, checkChain) are Rust's (src-tauri/src/zkapi/
 *     wallet.rs): the app reaches them through the step loop (ZkStepLoop below, driven by commands/zkapi.rs), the
 *     terminal through paws-storage. This file never sees the note secret.
 *   - the route's operations (state, use, fetch) are routstr.ts's, over its own Tor.
 *   - the chain reads go through the Tor RPC transport (internal.network.read).
 * When the note doesn't pay this call it returns "unpaid": the route then refuses the call, and the caller's fallback
 * order goes on (the user's own NEAR AI key, then OpenRouter, each asked: fallbackOrder.ts). With a note that can't
 * pay (withheld, exiting, too low, a successor not ready, an error) it also tells the route why (zkHold), so the
 * question can say so.
 */
import { z } from "zod";
import type { ZkClosed, ZkCredential, ZkFetch } from "./routstr";
import type { ZkPins } from "./zkapiPins";

/** Rust's note operations, JSON in and out. */
export interface ZkWallet {
  op(o: Record<string, unknown>): Promise<unknown>;
}
type Awaitable<T> = T | Promise<T>;
export interface ZkRoute {
  zkState(): Awaitable<{ open: string | null; queued: boolean; closed: ZkClosed[] }>;
  zkUse(cred: ZkCredential): Awaitable<unknown>;
  /** The closed connection's records are in Rust's journal: the route may forget them. */
  zkRecorded(nonceC: string): Awaitable<unknown>;
  /** Ends the open paid connection now (an exit), so its records are queued for recordClosed. */
  zkEnd(): Awaitable<unknown>;
  /** Ends the open paid connection if it is due for renewal (routstr.ts renewDue); whether it did. */
  zkRenew(): Awaitable<boolean>;
  zkFetch(f: ZkFetch): Promise<{ status: number; body: string }>;
  /** Why the profile's note can't pay the next call (shown in the fallback question), or null (no note). */
  zkHold(reason: string | null): Awaitable<unknown>;
}
/** The chain reads the pin checks need (the Tor RPC transport). */
export interface ZkChain {
  chainId(): Promise<string>;
  code(address: string): Promise<string>;
  vault(call: "stateSigningKeyX" | "stateSigningKeyY"): Promise<string>;
}

/** `notice`: something the user should be told (a node that failed, a withheld note), never sent to a model. */
export type ZkOutcome = { mode: "zk"; notice?: string } | { mode: "unpaid"; reason: string; notice?: string };

const Status = z.object({
  note: z.boolean(),
  balanceGwei: z.string().nullable(),
  withheld: z.string().nullable(),
  exiting: z.boolean(),
  /** `forgettable`: serverd's 404 for it would prove nothing was spent (Rust's session::forgettable). */
  pending: z.object({ nonceC: z.string(), nullifier: z.string(), closed: z.boolean(), forgettable: z.boolean(), sinceMs: z.number() }).nullable(),
  /** A credential dropped on serverd's 404 that may still have reached the node (Rust keeps its journal). */
  forgottenNonceC: z.string().nullable(),
});
type Status = z.infer<typeof Status>;
const Settled = z.object({ settled: z.enum(["charged", "unaccounted", "node_failed"]).nullable(), chargeGwei: z.string().optional() });
const Credential = z.object({ request: z.string(), nonceC: z.string(), budgetGwei: z.number(), offer: z.string() });

const NO_NOTE = "no zkAPI note";
const WITHDRAWING = "the zkAPI note is being withdrawn";
const WITHHELD = "the zkAPI note is withheld";
const NOT_SETTLED = "the last zkAPI connection's successor isn't ready yet";
/** serverd settles every connection within its settlement window (protocol v1 §5: W = 1,020 s after the credential),
 *  even one whose node or client died: past it and a margin, a successor still missing is the operator's failure. */
export const SETTLE_DEADLINE_MS = (1_020 + 300) * 1_000;
export const OVERDUE = "the last zkAPI connection is overdue: the operator hasn't settled it within its settlement window";
/** settleForExit's outcome when nothing is left pending. */
export const SETTLED = "settled";

/** Why the note can't pay, for the user (routstr.ts state().hold, then the chat and the credits chip): the operator
 *  hasn't settled the last connection; the note is being withdrawn; Rust withholds it; the node failed; anything else. */
export type ZkHoldKind = "settling" | "withdrawing" | "withheld" | "node" | "other";
export function holdKind(reason: string): ZkHoldKind {
  if (reason === WITHDRAWING) return "withdrawing";
  if (reason === WITHHELD) return "withheld";
  if (reason === NOT_SETTLED || reason === OVERDUE || reason.startsWith("the last zkAPI connection could not be settled")) return "settling";
  if (/^(the node's offer or note tree|serverd's attestation): HTTP/.test(reason)) return "node";
  return "other";
}
const unpaid = (reason: string, notice?: string): ZkOutcome => (notice ? { mode: "unpaid", reason, notice } : { mode: "unpaid", reason });
const status = async (w: ZkWallet): Promise<Status> => Status.parse(await w.op({ op: "status" }));
/** Why this note can't pay a connection, or null. */
function unusable(st: Status): ZkOutcome | null {
  if (!st.note) return unpaid(NO_NOTE);
  // An exit under way first: a withheld note being escaped is no longer a reason to offer the escape again.
  if (st.exiting) return unpaid(WITHDRAWING);
  if (st.withheld) return unpaid(WITHHELD, `zkAPI note withheld: ${st.withheld}. Terminate it in Settings → Private AI payments.`);
  return null;
}

/** The chain pins are checked once per process (protocol v1 §4: once per run, before the first proof). */
let chainChecked = false;

/**
 * A connection the node has just closed is settled with serverd a moment later: its successor is asked for this many
 * times, this far apart, before the call goes on without the note (the reference client polls the same way).
 */
export interface ZkFlowOptions {
  successorTries?: number;
  successorDelayMs?: number;
  /** The app's renewal (llm.prepare {renew}): an open connection due for renewal ends, and the next is paid now. */
  renew?: boolean;
  /** Ask for the successor until this long has passed, instead of successorTries times (a Withdraw's wait). */
  successorWithinMs?: number;
  /** For tests: the clock the settlement deadline is judged by. */
  now?: () => number;
}

/** The app locks: the open paid connection ends now (no more heartbeats, nothing more paid) and its records go into
 *  Rust's journal while local data is still open; its settlement waits for the next call after unlock. */
export async function endConnection(route: ZkRoute, wallet: ZkWallet): Promise<ZkOutcome> {
  await route.zkEnd();
  await recordClosed(route, wallet);
  return unpaid("the paid connection was closed (the app locked)");
}

/** How long a Withdraw waits for the last connection's settlement. A close sent through Tor doesn't always reach the
 *  node, which then settles at its idle timeout (45 s after the last request or heartbeat, routstr.ts), and serverd
 *  signs a moment later; under Rust's 120 s wait for this flow (commands/zkapi.rs NODE_TIMEOUT). */
export const EXIT_SETTLE_MS = 100_000;

/**
 * Before a Withdraw (the app's mutual close, commands/zkapi.rs): end the open paid connection, keep its records, and
 * take the operator's settlement of the last connection, without paying a new one. A credential never reserved (404)
 * is forgotten. "settled" when nothing is left pending; else why, and the close refuses.
 */
export async function settleForExit(route: ZkRoute, wallet: ZkWallet, opts: ZkFlowOptions = {}): Promise<ZkOutcome> {
  await route.zkEnd();
  await recordClosed(route, wallet);
  const st = await status(wallet);
  const p = st.pending;
  if (!p) return unpaid(SETTLED);
  if (p.forgettable && (await route.zkFetch({ kind: "evidence", nullifier: p.nullifier })).status === 404) {
    await wallet.op({ op: "forget", nonceC: p.nonceC });
    return unpaid(SETTLED);
  }
  return (await settleWhenReady(route, wallet, p.nonceC, { successorWithinMs: EXIT_SETTLE_MS, successorDelayMs: 3_000, ...opts }, st.forgottenNonceC)) ? unpaid(SETTLED) : unpaid(NOT_SETTLED);
}

/** Closed paid connections: what was seen on them prices their settlement. Rust keeps it first; only then does the
 *  route forget it, so a failed save loses nothing. Returns whether a paid connection is open or a credential waits. */
export async function recordClosed(route: ZkRoute, wallet: ZkWallet): Promise<{ open: string | null; queued: boolean }> {
  const state = await route.zkState();
  for (const c of state.closed) {
    await wallet.op({ op: "record", nonceC: c.nonceC, records: c.records });
    await route.zkRecorded(c.nonceC);
  }
  return state;
}

/** The pending connection's successor, installed by Rust once serverd has it; null when it isn't there in time. The
 *  forgotten credential's is asked for too: when it reached the node after all, its successor is the one serverd has. */
export async function settleWhenReady(route: ZkRoute, wallet: ZkWallet, nonceC: string, opts: ZkFlowOptions, forgotten: string | null = null): Promise<z.infer<typeof Settled> | null> {
  const tries = opts.successorTries ?? 8;
  const now = opts.now ?? Date.now;
  const until = opts.successorWithinMs === undefined ? null : now() + opts.successorWithinMs;
  const nonces = forgotten ? [nonceC, forgotten] : [nonceC];
  for (let i = 0; until === null ? i < tries : i === 0 || now() < until; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, opts.successorDelayMs ?? 1_500));
    for (const n of nonces) {
      const got = await route.zkFetch({ kind: "successor", nonceC: n });
      if (got.status !== 200) continue;
      // A refusal here (withheld) throws to the caller.
      const r = Settled.parse(await wallet.op({ op: "settle", nonceC: n, successor: got.body }));
      if (r.settled !== null) return r;
    }
  }
  return null;
}

/** Past serverd's settlement window, and serverd itself says it has no settlement (200 without one, or 404 for a
 *  request it doesn't know): evidence against the operator. A node that can't be reached (a 5xx through its tunnel) is
 *  not this; OperatorWatch counts those as unreachable instead. */
async function overdue(route: ZkRoute, p: { nonceC: string; sinceMs: number }, opts: ZkFlowOptions): Promise<boolean> {
  if ((opts.now ?? Date.now)() - p.sinceMs <= SETTLE_DEADLINE_MS) return false;
  const { status } = await route.zkFetch({ kind: "successor", nonceC: p.nonceC });
  return status === 200 || status === 404;
}

export async function prepareZk(route: ZkRoute, wallet: ZkWallet, chain: ZkChain, pins: ZkPins, opts: ZkFlowOptions = {}): Promise<ZkOutcome> {
  let out: ZkOutcome;
  try {
    out = await payment(route, wallet, chain, pins, opts);
  } catch (e) {
    await route.zkHold(e instanceof Error ? e.message.slice(0, 200) : "error");
    throw e;
  }
  if (out.mode === "unpaid") await route.zkHold(out.reason === NO_NOTE ? null : out.reason);
  return out;
}

async function payment(route: ZkRoute, wallet: ZkWallet, chain: ZkChain, pins: ZkPins, opts: ZkFlowOptions): Promise<ZkOutcome> {
  if (opts.renew) await route.zkRenew();
  const state = await recordClosed(route, wallet);
  if (state.open || state.queued) return { mode: "zk" };

  const st = await status(wallet);
  const blocked = unusable(st);
  if (blocked) return blocked;
  // The offer and the note tree don't depend on the last connection's settlement: fetched over Tor while it settles
  // (2-3 s saved on every new connection). Never left rejected, so an early return below can't leave it unhandled.
  const fetched = Promise.all([route.zkFetch({ kind: "offer" }), route.zkFetch({ kind: "snapshot" })]).catch((e: unknown) =>
    e instanceof Error ? e : new Error(String(e)),
  );

  let notice: string | undefined;
  const p = st.pending;
  if (p) {
    // Was it ever reserved? Asked for a credential still open when its process ended, and for one whose connection
    // closed with no reply over a minute ago (its driver died before the node reserved it: without this the note
    // waited forever for a successor serverd never signs). 404 = nothing spent: drop it and prove again.
    if (p.forgettable && (await route.zkFetch({ kind: "evidence", nullifier: p.nullifier })).status === 404) {
      await wallet.op({ op: "forget", nonceC: p.nonceC });
    } else {
      let r: z.infer<typeof Settled> | null;
      try {
        r = await settleWhenReady(route, wallet, p.nonceC, opts, st.forgottenNonceC);
      } catch (e) {
        return unusable(await status(wallet)) ?? unpaid(`the last zkAPI connection could not be settled (${e instanceof Error ? e.message.slice(0, 120) : "error"})`);
      }
      if (!r) return unpaid((await overdue(route, p, opts)) ? OVERDUE : NOT_SETTLED);
      if (r.settled === "node_failed") notice = `The node failed before settling a connection: serverd charged its whole budget (${r.chargeGwei} gwei).`;
      if (r.settled === "unaccounted") notice = `A connection from an earlier run (its requests weren't recorded here) settled at ${r.chargeGwei} gwei, within its budget.`;
    }
  }

  if (!chainChecked) {
    const reads = () =>
      Promise.all([
        chain.chainId(),
        chain.code(pins.vault),
        chain.code(pins.proofAdapter),
        chain.vault("stateSigningKeyX"),
        chain.vault("stateSigningKeyY"),
        route.zkFetch({ kind: "attestation" }),
      ]);
    // Asked once more on a failure, so one flaky read doesn't leave this call unpaid: a network failure over
    // Tor goes again on a new circuit (server/rpcTransport.ts), a provider's error reply (seen live: "RPC error in
    // eth_call") goes again as it is. These reads never change, so a real problem fails both times.
    const [chainId, vaultCode, adapterCode, stateKeyX, stateKeyY, att] = await reads().catch(reads);
    if (att.status !== 200) return unpaid(`serverd's attestation: HTTP ${att.status}`, notice);
    await wallet.op({ op: "checkChain", chainId, vaultCode, adapterCode, stateKeyX, stateKeyY, attestation: att.body });
    chainChecked = true;
  }

  const got = await fetched;
  if (got instanceof Error) throw got;
  const [offer, snapshot] = got;
  if (offer.status !== 200 || snapshot.status !== 200) return unpaid(`the node's offer or note tree: HTTP ${offer.status}/${snapshot.status}`, notice);
  const cred = Credential.parse(await wallet.op({ op: "prove", offer: offer.body, snapshot: snapshot.body }));
  await route.zkUse({ request: cred.request, nonceC: cred.nonceC, budgetGwei: cred.budgetGwei, offer: cred.offer });
  return notice ? { mode: "zk", notice } : { mode: "zk" };
}

/** For tests: the chain pins are checked again. */
export function resetChainCheck(): void {
  chainChecked = false;
}

/**
 * The app's step loop: Rust (commands/zkapi.rs) calls `step({ start: true })` before an llm.complete, then runs each
 * operation the flow asks for and calls `step({ result })` or `step({ error })` with what it got, until the flow is
 * done. Node can't call Rust in the app, so the flow's wallet waits here for Rust's next step.
 */
export type ZkFlowKind = "pay" | "renew" | "end" | "settle";
export type StepOut = { op: Record<string, unknown> } | { done: ZkOutcome };
export class ZkStepLoop {
  private waiting: { resolve: (v: unknown) => void; reject: (e: Error) => void } | null = null;
  private yielded: ((o: StepOut) => void) | null = null;
  /** The current flow; an abandoned one keeps running to its end but never reaches Rust again. */
  private flow = 0;

  /** `run` is the flow: before a call ("pay"), the app's renewal ("renew"), the lock's ("end": endConnection), or a
   *  Withdraw's ("settle": settleForExit). */
  constructor(private readonly run: (wallet: ZkWallet, kind: ZkFlowKind) => Promise<ZkOutcome>) {}

  step(input: { start: true; kind?: ZkFlowKind } | { result: unknown } | { error: string }): Promise<StepOut> {
    const out = new Promise<StepOut>((r) => (this.yielded = r));
    const w = this.waiting;
    this.waiting = null;
    if ("start" in input) {
      // A flow Rust abandoned (a timeout) ends now; a fresh one starts.
      w?.reject(new Error("abandoned"));
      const flow = ++this.flow;
      const wallet: ZkWallet = {
        op: (o) =>
          new Promise((resolve, reject) => {
            if (flow !== this.flow) return reject(new Error("abandoned"));
            this.waiting = { resolve, reject };
            this.emit(flow, { op: o });
          }),
      };
      void this.run(wallet, input.kind ?? "pay").then(
        (done) => this.emit(flow, { done }),
        (e: unknown) => this.emit(flow, { done: unpaid(`zkAPI: ${e instanceof Error ? e.message.slice(0, 200) : "error"}`) }),
      );
    } else if (!w) {
      this.emit(this.flow, { done: unpaid("zkAPI: no operation was waiting") });
    } else if ("error" in input) {
      w.reject(new Error(input.error));
    } else {
      w.resolve(input.result);
    }
    return out;
  }

  private emit(flow: number, o: StepOut): void {
    if (flow !== this.flow) return;
    const y = this.yielded;
    this.yielded = null;
    y?.(o);
  }
}
