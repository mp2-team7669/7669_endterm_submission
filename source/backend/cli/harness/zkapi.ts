// @pipeline zkapi-payment
/**
 * `pnpm harness zkapi`: the zkAPI note that pays the Routstr node (ZKRoutstr protocol v1 §8). Every transaction is
 * built, checked (signing/vault_check.rs) and signed in Rust through paws-storage, after a confirmation on an
 * interactive terminal and the wallet's PIN; nothing here holds the note or a key.
 */
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1";
import { CONNECT_TIMEOUT_MS, RENEW_BEFORE_MS, verifyOffer, zkOfferProblem } from "../../src/llm/routstr";
import { pipelineOptions, type SecurityConfig } from "../../src/security/switches";
import { settleWhenReady } from "../../src/llm/zkapiFlow";
import { zkPins } from "../../src/llm/zkapiPins";
import { Declined, readOnlyHistory, unlockWallet, withPin } from "./actions";
import { payWithNote, settleOnExit, zkRoute } from "./platform";
import { EXIT, UsageError, type Args } from "./args";
import { clean, printTable } from "./render";
import { Sidecar } from "./sidecar";
import { openLocalData, type LocalData } from "./storage";
import { assertInteractive, Terminal } from "./terminal";

const EXPLORER_TX = "https://sepolia.etherscan.io/tx";
const gweiToEth = (gwei: string) => (Number(gwei) / 1e9).toString();

export const ZKAPI_HELP = `The zkAPI note that pays the Routstr node (one proof per connection; Sepolia, test funds only):
  pnpm harness zkapi status                    The note: balance, a connection being settled, withheld, an escape
  pnpm harness zkapi deposit <w> [--gwei N]    Deposit from the wallet's main account (default: the vault's minimum, 0.001 ETH)
  pnpm harness zkapi close <w>                 Mutual close with the operator's clearance: the balance to the main account
  pnpm harness zkapi escape <w>                Leave without the operator (a 1-hour challenge period follows)
  pnpm harness zkapi finish <w>                Pay out an escape once its challenge period is over
  pnpm harness zkapi check <w> [--crash] [--no-pin] [--only 4,4b,4c,4d,4e,5a,5b]
                                               Test the whole setup: the node, the note, the wallet (PIN), paid replies
                                               (a new proof, a reused connection, JSON, a reply cut by its timeout and
                                               its retry, the wait typing ahead saves), settlement, the route without the note and the fallbacks it
                                               offers, your own NEAR AI key if set, the balance, and where the time
                                               went against the pipeline's clocks. --crash also kills the sidecar mid-reply and checks
                                               that a fresh one settles the lost connection and pays again. --no-pin skips
                                               step 3 (the wallet's balance; paying from the note needs no PIN). --only runs
                                               just those steps (4b and 4c need a connection from 4); 1, 2, 5 and 6 always run`;

interface Status {
  note: { noteId: number; balanceGwei: string; depositGwei: string } | null;
  depositPending: { amountGwei: string; tx: string | null } | null;
  connectionPending: boolean;
  withheld: string | null;
  escape: { noteId: number; challengeDeadline: number; tx: string } | null;
}

function walletArg(args: Args, usage: string): string {
  const w = args.pos[1];
  if (!w) throw new UsageError(`usage: ${usage}`);
  return w;
}

async function signed(term: Terminal, what: string, question: string, run: (pin: string) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  if (!(await term.confirm(question))) throw new Declined("cancelled: nothing was signed");
  const { result } = await withPin(term, what, (pin) => {
    console.log("Proving, signing and sending (this waits for the transaction to be mined)…");
    return run(pin);
  });
  return result;
}

async function runZkapi(args: Args, core: Pick<LocalData, "call">, term: Terminal, sc: Sidecar): Promise<number> {
  const sub = args.pos[0];
  // Every subcommand but status reads or writes the chain through paws-storage's bridge: its Tor must be up first
  // (the RPC transport refuses to send anything before, rightly).
  if (sub !== "status") await sc.rpcReady();
  switch (sub) {
    case "status": {
      const s = await core.call<Status>("wallet.zkapiStatus");
      printTable("ZKAPI NOTE", [
        ["Note", s.note ? `#${s.note.noteId}: ${s.note.balanceGwei} gwei of ${s.note.depositGwei} (${gweiToEth(s.note.balanceGwei)} ETH)` : "none"],
        ["Deposit waiting", s.depositPending ? `${s.depositPending.amountGwei} gwei, ${s.depositPending.tx ?? "not sent"}` : "no"],
        ["Connection being settled", s.connectionPending ? "yes" : "no"],
        ["Withheld", s.withheld ? `YES: ${s.withheld}. Leave with \`zkapi escape\`.` : "no"],
        ["Escape", s.escape ? `note #${s.escape.noteId}, payable after ${new Date(s.escape.challengeDeadline * 1000).toISOString()}` : "none"],
      ]);
      // A connection waiting to be settled: what serverd itself says about it (read-only, over the route's Tor).
      const { pending } = await core.call<{ pending: { nonceC: string; nullifier: string; closed: boolean } | null }>("zkapi", { op: "status" });
      if (pending) {
        const r = zkRoute(sc);
        const [evidence, successor] = await Promise.all([r.zkFetch({ kind: "evidence", nullifier: pending.nullifier }), r.zkFetch({ kind: "successor", nonceC: pending.nonceC })]);
        const body = (b: string) => clean(b).replace(/\s+/g, " ").slice(0, 400);
        printTable("CONNECTION BEING SETTLED", [
          ["Credential", `${pending.nonceC.slice(0, 12)}…, nullifier ${pending.nullifier.slice(0, 12)}…`],
          ["Here", pending.closed ? "closed, its records saved" : "not closed here (no records: the process ended with it open)"],
          ["serverd: reservation", `HTTP ${evidence.status}${evidence.status === 404 ? " (never reserved: nothing spent)" : `: ${reservedBy(evidence.body, pending.nonceC)}`}`],
          ["serverd: successor", `HTTP ${successor.status}: ${body(successor.body)}`],
        ]);
      }
      return EXIT.ok;
    }
    case "deposit": {
      const wallet = walletArg(args, "pnpm harness zkapi deposit <wallet> [--gwei N]");
      const gwei = args.v.get("--gwei");
      if (gwei !== undefined && !/^\d+$/.test(gwei)) throw new UsageError("--gwei must be a whole number of gwei");
      printTable(`ZKAPI DEPOSIT (${wallet})`, [
        ["Amount", gwei ? `${gwei} gwei (${gweiToEth(gwei)} ETH)` : "the vault's minimum, 1,000,000 gwei (0.001 ETH)"],
        ["From", "the wallet's main account"],
        ["What becomes public", "that this account deposited into the ZKRoutstr vault; which requests the note pays for stays private"],
        ["Trust", "the vault runs on zkAPI's single-party dev setup: its maker could forge proofs. Test funds only."],
      ]);
      const r = await signed(term, "deposit into the zkAPI vault", "Sign and send this deposit?", (pin) => core.call("wallet.zkapiDeposit", { wallet, pin, ...(gwei ? { amountGwei: gwei } : {}) }));
      printTable("ZKAPI NOTE CREATED", [["Note", `#${String(r.noteId)}`], ["Amount", `${String(r.amountGwei)} gwei`], ["Explorer", `${EXPLORER_TX}/${String(r.tx)}`]]);
      return EXIT.ok;
    }
    case "close": {
      const wallet = walletArg(args, "pnpm harness zkapi close <wallet>");
      const r = await signed(term, "close the zkAPI note", "Ask the operator for clearance, then sign and send the close?", (pin) => core.call("wallet.zkapiClose", { wallet, pin }));
      printTable("ZKAPI NOTE CLOSED", [["Paid to the main account", `${String(r.paidGwei)} gwei`], ["Explorer", `${EXPLORER_TX}/${String(r.tx)}`]]);
      return EXIT.ok;
    }
    case "escape": {
      const wallet = walletArg(args, "pnpm harness zkapi escape <wallet>");
      const r = await signed(term, "escape the zkAPI note", "Leave without the operator (a connection still being settled concedes its budget)?", (pin) => core.call("wallet.zkapiEscape", { wallet, pin }));
      printTable("ZKAPI ESCAPE STARTED", [
        ["Pays", `${String(r.paysGwei)} gwei (conceded ${String(r.conceded)})`],
        ["Payable after", new Date(Number(r.challengeDeadline) * 1000).toISOString()],
        ["Explorer", `${EXPLORER_TX}/${String(r.tx)}`],
      ]);
      return EXIT.ok;
    }
    case "finish": {
      const wallet = walletArg(args, "pnpm harness zkapi finish <wallet>");
      const r = await signed(term, "finish the zkAPI escape", "Sign and send the escape's payout?", (pin) => core.call("wallet.zkapiFinishEscape", { wallet, pin }));
      printTable("ZKAPI ESCAPE PAID OUT", [["Paid to the main account", `${String(r.paidGwei)} gwei`], ["Explorer", `${EXPLORER_TX}/${String(r.tx)}`]]);
      return EXIT.ok;
    }
    case "check":
      return check(walletArg(args, "pnpm harness zkapi check <wallet> [--crash] [--no-pin] [--only 4,4b,…]"), core, term, sc, {
        crash: args.b.has("--crash"),
        pin: !args.b.has("--no-pin"),
        only: onlySteps(args.v.get("--only")),
      });
    default:
      throw new UsageError(`unknown zkapi subcommand '${sub ?? ""}' (use status, deposit, close, escape, finish, check, or help)`);
  }
}

export async function zkapi(args: Args): Promise<number> {
  const sub = args.pos[0];
  if (!sub || sub === "help" || args.b.has("--help")) {
    console.log(ZKAPI_HELP);
    return EXIT.ok;
  }
  assertInteractive();
  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  const term = new Terminal();
  let history: Awaited<ReturnType<typeof openLocalData>> | null = null;
  try {
    history = await openLocalData(term, args, readOnlyHistory);
    if (!history.wallet) throw new Declined("zkapi commands need encrypted local data (run without --no-storage)");
    // rpcReady() then waits on paws-storage's own bridge, the one that sends the vault transactions.
    sc.useWalletCore(history.wallet);
    return await runZkapi(args, history.wallet, term, sc);
  } catch (e) {
    if (e instanceof Declined) {
      console.log(`Cancelled: ${clean(e.message)}`);
      return EXIT.declined;
    }
    throw e;
  } finally {
    term.close();
    history?.close();
    sc.stop();
  }
}

// ---- pnpm harness zkapi check <wallet>: the whole setup, end to end, with a pass/fail table ----

const MODEL = "z-ai/glm-5.3-flash";
/** The node's idle limit when its offer could not be read in step 1 (the PAWS node's). */
const DEFAULT_IDLE_S = 45;

type Row = [step: string, result: "PASS" | "FAIL" | "INFO", detail: string];

/** The steps `--only` can pick; 1, 2, 5 and 6 (the node, the note, settling, the balance) always run. */
const STEPS = ["4", "4b", "4c", "4d", "4e", "5a", "5b"] as const;
type Step = (typeof STEPS)[number];
const isStep = (s: string): s is Step => (STEPS as readonly string[]).includes(s);

function onlySteps(value: string | undefined): ReadonlySet<Step> | null {
  if (value === undefined) return null;
  const picked = value.split(",").map((s) => s.trim());
  const bad = picked.filter((s) => !isStep(s));
  if (bad.length) throw new UsageError(`--only takes ${STEPS.join(", ")}; not ${bad.join(", ")}`);
  return new Set(picked.filter(isStep));
}

interface CheckOptions {
  crash: boolean;
  /** Step 3 asks for the wallet's PIN to show the main account's balance. */
  pin: boolean;
  only: ReadonlySet<Step> | null;
}

async function check(wallet: string, raw: Pick<LocalData, "call">, term: Terminal, sc: Sidecar, opts: CheckOptions): Promise<number> {
  const rows: Row[] = [];
  const runs = (step: Step) => opts.only === null || opts.only.has(step);
  // Every settlement Rust makes during the run, whichever step asks for it: the note's balance must drop by exactly their sum.
  const charges: bigint[] = [];
  const core: Pick<LocalData, "call"> = {
    call: async <T,>(method: string, params: object = {}): Promise<T> => {
      const r = await raw.call<T>(method, params);
      const settled = method === "zkapi" && "op" in params && params.op === "settle" ? SettleResult.safeParse(r).data : undefined;
      if (settled?.settled) charges.push(BigInt(settled.chargeGwei));
      return r;
    },
  };
  const row = (step: string, ok: boolean | null, detail: string) => {
    const r: Row = [step, ok === null ? "INFO" : ok ? "PASS" : "FAIL", detail];
    rows.push(r);
    console.log(`  ${r[1].padEnd(4)}  ${step}: ${detail}`);
  };
  const pins = zkPins();
  if (!pins) throw new UsageError("this checkout has no ZKRoutstr pins (ZKRoutstr-API/protocol/pins.json)");
  const route = zkRoute(sc);
  const note = () => core.call<Status>("wallet.zkapiStatus");

  /** From the signed offer: the node's idle close, which the heartbeat must outlast (step 4). */
  let idleS = DEFAULT_IDLE_S;
  console.log("\n1. The node (read-only, over Tor)");
  try {
    const offer = await route.zkFetch({ kind: "offer" });
    if (offer.status !== 200) row("signed offer", false, `HTTP ${offer.status}: is the node up, and PAWS_ROUTSTR_URL its current URL?`);
    else {
      const { offer: o } = verifyOffer(offer.body, pins.nodePubkey);
      idleS = o.idle_timeout_s;
      const problem = zkOfferProblem(o, pins);
      row("signed offer", problem === null, problem ?? `signed by the pinned key ${pins.nodePubkey.slice(0, 8)}…, E2EE, HTTP/2, the pinned zkAPI terms`);
      // The same offer checked against another key must be refused as tampering (never a fallback).
      const other = Buffer.from(schnorr.getPublicKey(randomBytes(32))).toString("hex");
      const refused = refusal(() => verifyOffer(offer.body, other));
      row("offer under another key", refused === "tampered", refused === null ? "ACCEPTED: the pin is not enforced" : `refused (${refused})`);
    }
    const [snap, att] = await Promise.all([route.zkFetch({ kind: "snapshot" }), route.zkFetch({ kind: "attestation" })]);
    row("note tree", snap.status === 200, snap.status === 200 ? `${JSON.parse(snap.body).next_note_id} notes` : `HTTP ${snap.status}`);
    row("server attestation", att.status === 200, `HTTP ${att.status}`);
  } catch (e) {
    row("node", false, (e as Error).message.slice(0, 160));
  }

  console.log("\n2. The note");
  const before = await note();
  row("note", Boolean(before.note) && !before.withheld, before.note ? `#${before.note.noteId}, ${before.note.balanceGwei} gwei${before.withheld ? `, WITHHELD: ${before.withheld}` : ""}` : "none: run `pnpm harness zkapi deposit <wallet>` first");
  if (before.escape) {
    const at = new Date(before.escape.challengeDeadline * 1000).toLocaleTimeString();
    row("escape", false, `note #${before.escape.noteId} is being withdrawn without the operator: it pays nothing more. Run \`pnpm harness zkapi finish ${wallet}\` after ${at}, then \`zkapi deposit ${wallet}\``);
  }
  if (!before.note || before.withheld || before.escape) return report(rows);

  if (opts.pin) {
    console.log("\n3. The wallet (PIN) and the chain (Tor RPC)");
    await unlockWallet(core, term, wallet);
    const accounts = await core.call<{ accounts: { address: string }[] }>("wallet.accounts", { name: wallet });
    const main = accounts.accounts[0]?.address;
    if (main) {
      const wei = await sc.call<string>("internal.network.read", { operation: "balance", account: main, block: "latest" });
      row("main account", true, `${main}: ${Number(BigInt(wei)) / 1e18} ETH on Sepolia`);
    }
  }

  // Each note operation Rust runs (status, record, settle, prove) and each fetch over Tor (serverd's successor, the
  // node's offer and note tree, the chain), timed; repeats add up ("successor 3× 4.2 s"). Fetches overlap (the offer
  // and the note tree are fetched while the last connection settles), so the parts can add up to more than prepare.
  const ops = new Map<string, { n: number; ms: number }>();
  const opsText = () => [...ops].map(([k, v]) => `${k} ${v.n > 1 ? `${v.n}× ` : ""}${secs(v.ms)}`).join(", ");
  const time = async <T,>(k: string | null, run: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    const r = await run();
    if (k) {
      const v = ops.get(k) ?? { n: 0, ms: 0 };
      ops.set(k, { n: v.n + 1, ms: v.ms + Date.now() - t });
    }
    return r;
  };
  const field = (params: object, key: string) => (key in params ? String(Reflect.get(params, key)) : null);
  const timed: Pick<LocalData, "call"> = { call: <T,>(m: string, p: object = {}) => time(field(p, "op") ?? m, () => core.call<T>(m, p)) };
  const fetchName = (m: string, p: object) => (m === "internal.zkapi.fetch" ? field(p, "kind") : m === "internal.network.read" ? "chain" : null);
  const timedSc = (s: Sidecar): Pick<Sidecar, "call"> => ({ call: <T,>(m: string, p: object = {}) => time(fetchName(m, p), () => s.call<T>(m, p)) });
  const paidCall = async (n: number | string, what: string, prompt: string, schema?: object, s: Sidecar = sc) => {
    ops.clear();
    const t0 = Date.now();
    const r = zkRoute(s);
    const before = await r.zkState();
    const out = await payWithNote(timedSc(s), timed);
    const prepared = Date.now();
    if (out?.notice) row(`call ${n}: before`, null, out.notice);
    const label = `call ${n}: ${what}`;
    // Nothing is sent unless the note paid: an unpaid call would only test the refusal (step 5a) or a fallback.
    if (out?.mode !== "zk") {
      row(label, false, out ? out.reason : "no pins");
      return { before, after: await r.zkState(), ok: false, ms: Date.now() - t0 };
    }
    const res = await s.call<{ ok: boolean; model?: string; content?: string; usage?: { completionTokens: number }; via?: { route: string; chargeGwei?: number }; error?: { kind: string; message: string } }>("llm.complete", {
      model: MODEL,
      messages: [{ role: "user", content: prompt }],
      // As the pipeline (llmLoop.ts): GLM reasons before it answers, and a small cap leaves no text. The pipeline's own
      // timeout is llmTimeoutMs (45 s by default); this one is longer so a slow call is measured, not cut.
      maxTokens: 3072,
      timeoutMs: 180_000,
      ...(schema ? { responseSchema: schema } : {}),
      ...NODE_ONLY,
    });
    const done = Date.now();
    const status = await s.call<{ fallback?: { at: number; via: string; reason: string }; node: { lastCall?: Timings } }>("llm.status");
    const fell = (status.fallback?.at ?? 0) >= t0;
    if (fell) row(label, false, `fell back (${status.fallback?.via ?? "?"}): ${status.fallback?.reason ?? "?"}`);
    else if (!res.ok || res.model !== MODEL) row(label, false, `failed: ${res.error?.message ?? res.model ?? "?"}`);
    else if (schema && !isJson(res.content)) row(label, false, `the reply is not JSON: ${clean(res.content ?? "").slice(0, 80)}`);
    else if (res.via?.route !== "node") row(label, false, `answered by ${res.via?.route ?? "an untagged route"}, not the node`);
    else row(label, true, `NEAR answered through the node (${res.model}), ${secs(done - t0)}, ${res.usage?.completionTokens ?? "?"} tokens out, ${res.via.chargeGwei ?? "?"} gwei`);
    // lastCall is the last answered call's: a failed call has none of its own.
    const t = res.ok ? status.node.lastCall : undefined;
    // The route's clocks (routstr.ts Connection.send): CONNECT_TIMEOUT_MS until the driver takes the request (its 2PC
    // setup on a new connection), then the request's own llmTimeoutMs.
    const setup = t?.armMs ?? 0;
    if (t && t.requestMs - setup > llmTimeoutMs) over.push(`call ${n} request ${secs(t.requestMs - setup)} after setup`);
    if (t && t.connectMs + setup > CONNECT_TIMEOUT_MS) over.push(`call ${n} setup ${secs(t.connectMs + setup)}`);
    timings.push([
      `call ${n}`,
      `prepare ${secs(prepared - t0)} [${opsText() || "nothing: the connection was open"}]` +
        (t ? ` · attest ${secs(t.attestMs)} · connect ${secs(t.connectMs)} · request ${secs(t.requestMs)}${requestParts(t)} · signature ${secs(t.signatureMs)}` : "") +
        ` · total ${secs(done - t0)}`,
    ]);
    return { before, after: await r.zkState(), ok: res.ok && !fell, ms: done - t0 };
  };
  const timings: [string, string][] = [];
  /** The pipeline's clocks: a reply past llmTimeoutMs would have been cut in chat (and retried, paid again). */
  const llmTimeoutMs = pipelineOptions(await sc.call<SecurityConfig>("security.config")).llmTimeoutMs;
  const over: string[] = [];

  let second: Awaited<ReturnType<typeof paidCall>> | null = null;
  if (runs("4")) {
    console.log("\n4. Paid replies: the heartbeat keeps the connection; the lock ends it; the next proves anew; the third reuses it");
    const first = await paidCall(1, "paid by the note", "In one sentence: what is gas on Ethereum?");
    if (!first.ok) return report(rows, timings);
    // Past the node's idle close and NEAR's ~65 s HTTP/2 one: only the client heartbeat keeps the connection open.
    const heldS = Math.max(idleS, 65) + 10;
    await idle(heldS, "the heartbeat keeps the connection open");
    const held = await paidCall("1b", `after ${heldS} s idle`, "In one sentence: what is a block explorer?");
    const kept = held.ok && first.after.open !== null && held.before.open === first.after.open && held.after.open === first.after.open;
    row("heartbeat", kept, kept ? `call 1b went on call 1's connection after ${heldS} s idle, in ${secs(held.ms)}` : "call 1b did not find call 1's connection open");
    await lock(route);
    second = await paidCall(2, "paid by a new proof", "In one sentence: what is a nonce?");
    const third = await paidCall(3, "JSON on the same connection", 'Reply with JSON only: {"answer": "<one word: the currency of Ethereum>"}', {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    });
    if (second.ok && third.ok) {
      const reused = second.after.open !== null && third.before.open === second.after.open && third.after.open === second.after.open;
      row("connection reuse", reused, reused ? "call 3 went on call 2's paid connection (one proof for both)" : "call 3 did not reuse call 2's connection");
    }
    row(
      "pipeline clocks",
      timings.length === 0 ? null : over.length === 0,
      over.length === 0 ? `every reply within llmTimeoutMs ${secs(llmTimeoutMs)} and setup within ${secs(CONNECT_TIMEOUT_MS)}` : `past the clock in chat: ${over.join(", ")} (llmTimeoutMs ${secs(llmTimeoutMs)})`,
    );
  }

  if (runs("4b")) {
    console.log("\n4b. A reply cut by its timeout, then the retry (what the LLM loop does after a timeout)");
    if ((await route.zkState()).open === null) row("call 4: cut by its timeout", null, "no paid connection open: skipped");
    else {
      const cut = await sc.call<{ ok: boolean; error?: { kind: string; message: string } }>("llm.complete", {
        model: MODEL,
        messages: [{ role: "user", content: "Explain in three paragraphs how Ethereum gas pricing works." }],
        maxTokens: 3072,
        timeoutMs: CUT_MS,
        ...NODE_ONLY,
      });
      row("call 4: cut by its timeout", !cut.ok && cut.error?.kind === "timeout", cut.ok ? `answered within ${secs(CUT_MS)}: nothing was cut` : `${cut.error?.kind}: ${cut.error?.message ?? "?"}`);
      await paidCall(5, "the retry after the cut", "In one sentence: what is a block?");
    }
  }

  if (runs("4c")) {
    console.log(`\n4c. Typing ahead: the app opens the paid connection while the user types (${secs(TYPING_MS)} here)`);
    await lock(route);
    // What Rust's before_llm runs for llm.prepare: the note's steps (settle, prove), then the route opens the connection.
    const typing = await payWithNote(sc, timed);
    if (typing?.mode !== "zk") row("call 6: after typing ahead", false, typing ? typing.reason : "no pins");
    else {
      await sc.call("llm.prepare", { typing: true });
      for (let left = TYPING_MS / 1000; left > 0; left -= 5) {
        process.stdout.write(`\r  typing ${String(left).padStart(2)} s…`);
        await new Promise((r) => setTimeout(r, 5_000));
      }
      process.stdout.write("\n");
      const ahead = await paidCall(6, "after typing ahead", "In one sentence: what is a smart contract?");
      if (ahead.ok && second?.ok)
        row(
          "typing ahead",
          ahead.ms < second.ms,
          `the user waited ${secs(ahead.ms)} after Send, against ${secs(second.ms)} for call 2 (the same new connection, opened at Send): ${secs(second.ms - ahead.ms)} saved`,
        );
    }
  }

  if (runs("4d")) {
    console.log(`\n4d. Opened at unlock: the app pays and opens the connection when local data is unlocked; the first message comes ${UNLOCK_IDLE_S} s later`);
    await lock(route);
    // What the app's prepareAtUnlock runs: llm.prepare, not typing; the heartbeat keeps the unused connection open.
    const paid = await payWithNote(sc, timed);
    if (paid?.mode !== "zk") row("call 6b: after unlock", false, paid ? paid.reason : "no pins");
    else {
      await sc.call("llm.prepare", { typing: false });
      await idle(UNLOCK_IDLE_S, "the setup runs, then the heartbeat keeps the connection open");
      const opened = (await route.zkState()).open;
      const first = await paidCall("6b", "after unlock", "In one sentence: what is a wallet address?");
      const kept = first.ok && opened !== null && first.before.open === opened && first.after.open === opened;
      row("opened at unlock", kept, kept ? `the first message went on the connection opened at unlock, in ${secs(first.ms)}` : "the connection opened at unlock was not open for the first message");
    }
  }

  if (runs("4e")) {
    console.log(`\n4e. Renewal: a connection near the node's ${MAX_CONNECTION_S} s limit is replaced while the user reads (${Math.round(RENEW_AT_S / 60)} min idle first)`);
    await lock(route);
    const paid = await payWithNote(sc, timed);
    if (paid?.mode !== "zk") row("renewal", false, paid ? paid.reason : "no pins");
    else {
      await sc.call("llm.prepare", { typing: false });
      const opened = Date.now();
      await idle(RENEW_AT_S, "the heartbeat keeps the connection open until it is due for renewal");
      const old = (await route.zkState()).open;
      // What the app's renewConnection runs (llm.prepare {renew}); a heartbeat that just ran makes it not quiet yet,
      // so it is asked again a few seconds later, as the sidecar asks the app again.
      let renewed: string | null = null;
      for (let i = 0; i < 4 && renewed === null; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 5_000));
        const out = await payWithNote(sc, timed, { renew: true });
        const st = await route.zkState();
        if (out?.mode === "zk" && st.open !== old) renewed = st.open ?? (st.queued ? "queued" : null);
      }
      if (old === null || renewed === null) row("renewal", false, old === null ? "the connection was not open when due" : "the old connection was not replaced");
      else {
        await sc.call("llm.prepare", { typing: false });
        const at = Math.round((Date.now() - opened) / 1000);
        await idle(RENEW_READ_S, "the user reads; the new connection's setup runs");
        const next = await paidCall(7, "after renewal", "In one sentence: what is gas?");
        const onNew = next.ok && next.before.open !== null && next.before.open !== old && next.after.open === next.before.open;
        row("renewal", onNew, onNew ? `replaced at ${at} s, before the node's ${MAX_CONNECTION_S} s; the next message went on the new connection in ${secs(next.ms)}` : "the next message did not go on the renewed connection");
      }
    }
  }

  /** What the app's lock does (commands/zkapi.rs end_connection): the paid connection ends, its records saved. */
  async function lock(r: typeof route): Promise<void> {
    await settleOnExit(sc, core);
    const st = await r.zkState();
    row("lock ends the connection", st.open === null && st.closed.length === 0, st.open === null ? "closed, its records in the journal" : "STILL OPEN");
  }

  /** The note's pending connection, settled as the flow does: never reserved (404) → forgotten, else its successor. */
  const settlePending = async (label: string, s: Sidecar, tries: number) => {
    try {
      const { pending, forgottenNonceC } = await core.call<{ pending: { nonceC: string; nullifier: string; closed: boolean; forgettable: boolean } | null; forgottenNonceC: string | null }>("zkapi", { op: "status" });
      if (!pending) return row(label, true, "nothing to settle");
      const r = zkRoute(s);
      if (pending.forgettable && (await r.zkFetch({ kind: "evidence", nullifier: pending.nullifier })).status === 404) {
        await core.call("zkapi", { op: "forget", nonceC: pending.nonceC });
        return row(label, false, "a proved credential never reached the node (forgotten, nothing spent)");
      }
      const got = await settleWhenReady(r, { op: (o) => core.call("zkapi", o) }, pending.nonceC, { successorTries: tries }, forgottenNonceC);
      const want = pending.closed ? "charged" : "unaccounted";
      row(label, got !== null && got.settled === want, got ? `${got.settled}, ${got.chargeGwei} gwei` : "serverd has no successor yet (`zkapi status` later)");
    } catch (e) {
      row(label, false, (e as Error).message.slice(0, 160));
    }
  };

  console.log("\n5. Settling the last connection");
  await settleOnExit(sc, core);
  await settlePending("last connection", sc, 8);

  const keys = await sc.call<{ nearKeyConfigured?: boolean; openRouterKeyConfigured: boolean; node: { connection: string } }>("llm.status");
  if (runs("5a")) {
    console.log("\n5a. Without the note: the route refuses and offers only the user's own keys; nothing is sent");
    const unpaid = async (label: string, hold: string | null, kind: string) => {
      await route.zkHold(hold);
      const res = await sc.call<{ ok: boolean; error?: { kind: string; message: string; nearKeyAvailable?: boolean; fallbackAvailable?: boolean } }>("llm.complete", {
        model: MODEL,
        messages: [{ role: "user", content: "In one sentence: what is gas?" }],
        timeoutMs: 30_000,
        provider: "near",
        askBeforeFallback: true,
      });
      const e = res.error;
      const flags = e ? Boolean(e.nearKeyAvailable) === Boolean(keys.nearKeyConfigured) && Boolean(e.fallbackAvailable) === keys.openRouterKeyConfigured : false;
      const ok = !res.ok && e?.kind === kind && flags;
      row(label, ok, res.ok ? "ANSWERED without a note: something else paid" : `${e?.kind}: ${e?.message ?? "?"}; offers ${[e?.nearKeyAvailable && "own NEAR key", e?.fallbackAvailable && "OpenRouter"].filter(Boolean).join(" + ") || "nothing"}${flags ? "" : " (NOT the keys that are set)"}`);
    };
    const open = (await route.zkState()).open;
    if (open !== null) row("route without the note", null, "a paid connection is still open: skipped (it may carry calls already paid for)");
    else {
      await unpaid("note held", "held by zkapi check", "quota");
      await unpaid("no note", null, "unavailable");
      await route.zkHold(null);
    }
  }

  if (runs("5b")) {
    console.log("\n5b. Your own NEAR AI key, straight to NEAR (attested, E2EE, OHTTP); never the note");
    if (!keys.nearKeyConfigured) row("own NEAR key", null, "no NEAR AI key set (NEARAI_API_KEY): skipped");
    else {
      const t0 = Date.now();
      const res = await sc.call<{ ok: boolean; model?: string; error?: { kind: string; message: string } }>("llm.complete", {
        model: MODEL,
        messages: [{ role: "user", content: "In one sentence: what is a nonce?" }],
        maxTokens: 3072,
        timeoutMs: 180_000,
        provider: "near_key",
        askBeforeFallback: true,
      });
      const fell = ((await sc.call<{ fallback?: { at: number } }>("llm.status")).fallback?.at ?? 0) >= t0;
      row("own NEAR key", res.ok && !fell && res.model === MODEL, res.ok ? `NEAR answered with your key (${res.model}), ${secs(Date.now() - t0)}${fell ? ", but marked as a fallback" : ""}` : `${res.error?.kind}: ${res.error?.message ?? "?"}`);
    }
  }

  if (opts.crash) {
    console.log("\n5c. A crash mid-reply: the sidecar is killed, a fresh one settles what it lost, then pays again");
    const paid = await payWithNote(sc, core).catch(() => null);
    if (paid?.mode !== "zk") row("crash", false, `the doomed call would not be paid by the note: ${paid ? paid.reason : "error"}`);
    void sc
      .call("llm.complete", {
        model: MODEL,
        messages: [{ role: "user", content: "Explain in three paragraphs how Ethereum gas pricing works." }],
        maxTokens: 3072,
        timeoutMs: 180_000,
        ...NODE_ONLY,
      })
      .catch(() => undefined);
    // Until the paid connection is open, then into its setup or reply (~45 s of 2PC setup over Tor first).
    for (let i = 0; i < 60; i++) {
      const st = await sc.call<{ node: { connection: string } }>("llm.status");
      if (st.node.connection === "open") break;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    await new Promise((r) => setTimeout(r, 55_000));
    sc.kill();
    row("crash", null, "the sidecar was killed with a paid connection open; its records were never saved");
    const fresh = new Sidecar({});
    try {
      fresh.useWalletCore(core);
      await fresh.rpcReady();
      // The node notices the closed connection and settles it with serverd: up to ~2 minutes.
      await settlePending("crashed connection", fresh, 80);
      const after = await paidCall(7, "paid after the crash", "In one sentence: what is a block?", undefined, fresh);
      if (!after.ok) row("after the crash", false, "the first call after the crash was not paid by the note");
      await settleOnExit(fresh, core);
      await settlePending("last connection after the crash", fresh, 8);
    } finally {
      fresh.stop();
    }
  }

  console.log("\n6. The note after");
  const after = await note();
  if (after.note) {
    const spent = BigInt(before.note.balanceGwei) - BigInt(after.note.balanceGwei);
    const sum = charges.reduce((a, c) => a + c, 0n);
    const settlements = `settlements ${charges.join(" + ") || "none"} = ${sum} gwei`;
    // A connection still settling has its charge outside the sum: only the direction can be checked then.
    if (after.connectionPending) row("balance", !after.withheld && spent >= sum, `${before.note.balanceGwei} → ${after.note.balanceGwei} gwei, ${spent} spent; ${settlements}, one still settling (not compared)`);
    else row("balance", !after.withheld && spent === sum, `${before.note.balanceGwei} → ${after.note.balanceGwei} gwei, ${spent} spent; ${settlements}${spent === sum ? "" : ": THE NOTE MOVED BY ANOTHER AMOUNT"}`);
  }
  if (after.withheld) row("withheld", false, after.withheld);
  return report(rows, timings);
}

/**
 * The node route only: asking callers get the fallback flags back instead of OpenRouter answering (service.ts), so a
 * failing check never spends the user's OpenRouter or NEAR key.
 */
const NODE_ONLY = { provider: "near", askBeforeFallback: true } as const;
/** From unlock to the first message (step 4d): past the slowest setup seen (89 s), so only the heartbeat keeps it. */
const UNLOCK_IDLE_S = 120;
/** How long the simulated user types before Send (step 4c). */
const TYPING_MS = 20_000;

/** Waits with nothing sent by the check. */
async function idle(seconds: number, why: string): Promise<void> {
  for (let left = seconds; left > 0; left -= 5) {
    process.stdout.write(`\r  idle ${String(left).padStart(2)} s (${why})…`);
    await new Promise((r) => setTimeout(r, 5_000));
  }
  process.stdout.write("\n");
}

/** Step 4e: the node's max_connection_s (pins), the idle until renewal is due (RENEW_BEFORE_MS before it, plus a
 *  margin), and how long the user "reads" while the new connection's setup runs (past the slowest setup seen, 89 s). */
const MAX_CONNECTION_S = zkPins()?.maxConnectionS ?? 900;
const RENEW_AT_S = MAX_CONNECTION_S - RENEW_BEFORE_MS / 1000 + 15;
const RENEW_READ_S = 100;

/** Which credential serverd reserved the note state for, and when: is it this computer's pending one? */
function reservedBy(raw: string, ours: string): string {
  const found: Record<string, unknown> = {};
  const walk = (v: unknown): void => {
    if (typeof v !== "object" || v === null) return;
    for (const [k, x] of Object.entries(v)) {
      if (["client_request_id", "request_time", "status", "outcome", "charge_basis", "charge_applied"].includes(k) && !(k in found)) found[k] = x;
      walk(x);
    }
  };
  try {
    walk(JSON.parse(raw));
  } catch {
    return `not JSON: ${clean(raw).slice(0, 160)}`;
  }
  const id = typeof found.client_request_id === "string" ? found.client_request_id.replace(/^0x/, "") : null;
  const when = typeof found.request_time === "number" ? new Date(found.request_time * 1000).toISOString() : String(found.request_time ?? "?");
  const whose = id === null ? "credential not named" : id === ours.replace(/^0x/, "") ? "THIS credential" : `ANOTHER credential, ${id.slice(0, 12)}…`;
  const rest = Object.entries(found)
    .filter(([k]) => k !== "client_request_id" && k !== "request_time")
    .map(([k, x]) => `${k}=${JSON.stringify(x)}`)
    .join(", ");
  return `reserved for ${whose} at ${when}${rest ? `; ${rest}` : ""}`;
}

/** A cut short enough to land inside GLM's reasoning on an open connection. */
const CUT_MS = 4_000;
/** The RouteError kind a check throws, or null when it passes. */
function refusal(f: () => unknown): string | null {
  try {
    f();
    return null;
  } catch (e) {
    return e instanceof Error && "kind" in e && typeof e.kind === "string" ? e.kind : "error";
  }
}

const SettleResult = z.object({ settled: z.enum(["charged", "unaccounted", "node_failed"]).nullable(), chargeGwei: z.string().regex(/^\d+$/) });

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
type Timings = Record<"attestMs" | "connectMs" | "requestMs" | "signatureMs", number> & Partial<Record<"armMs" | "ttftMs" | "streamMs", number>>;
/** The request's parts: the driver's 2PC setup, the TLS handshake and the receipt (the rest), first data, generation. */
function requestParts(t: Timings): string {
  if (t.armMs === undefined || t.ttftMs === undefined || t.streamMs === undefined) return "";
  const rest = t.requestMs - t.armMs - t.streamMs;
  return ` [setup ${secs(t.armMs)}, TLS + receipt ${secs(rest)}, first data ${secs(t.ttftMs)}, generation ${secs(t.streamMs - t.ttftMs)}]`;
}
function isJson(text: string | undefined): boolean {
  try {
    JSON.parse(text ?? "");
    return true;
  } catch {
    return false;
  }
}

function report(rows: Row[], timings: [string, string][] = []): number {
  if (timings.length) printTable("WHERE THE TIME WENT", timings);
  printTable("ZKAPI CHECK", rows.map(([step, result, detail]) => [`${result}  ${step}`, detail]));
  const failed = rows.filter((r) => r[1] === "FAIL").length;
  console.log(failed ? `\n${failed} check(s) failed.` : "\nAll checks passed.");
  return failed ? EXIT.error : EXIT.ok;
}
