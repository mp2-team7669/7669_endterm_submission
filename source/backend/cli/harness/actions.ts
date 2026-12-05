/**
 * Signing from the terminal, on the same sidecar methods and in the same order as the app's
 * Send / Swap flows (frontend/src/features/actions/api.ts):
 *
 *   1. the PIN typed at the review card is the approval
 *   2. sign. Sends: the wallet core signs (Rust, the app's own signer, through paws-storage) with the
 *      PIN for that one signature, after its spending policy; the sidecar verifies the signed bytes
 *      again (internal.send.attachSigned). Swap steps also sign in the Rust wallet core.
 *   3. the hash is saved BEFORE broadcast, to the app's encrypted tracked_transactions table
 *      (storage.ts, the app's own Rust storage). Signing requires unlocked local data.
 *   4. broadcast exactly the signed bytes, once; an unclear result is never re-signed
 *
 * A prepared send that expired is never signed: prepare it again and review the new numbers.
 */
import type { ReviewExpectation_Deserialize as ReviewExpectation, SigningReview_Serialize as SigningReview } from "../../src/platform/bindings";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { formatUnits } from "viem";
import { dirname } from "node:path";
import { clean, printSigningReview } from "./render";
import type { Sidecar } from "./sidecar";
import type { LocalData, PreparedSend, Signed, TxHistory, TxState } from "./storage";
import type { Terminal } from "./terminal";

const MAX_PIN_TRIES = 3;

export class Declined extends Error {
  override name = "Declined";
}

export interface Outcome {
  hash: string;
  chainId: string;
  state: "pending" | "confirmed" | "reverted" | "rejected" | "unclear";
  explorerUrl?: string;
  detail?: string;
}

/** Appends a line to a file only this user can read (dir 0700, file 0600). */
export function appendPrivate(file: string, line: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, line + "\n", { mode: 0o600 });
  chmodSync(file, 0o600); // an older file may have been created with the default mode
}

export function readOnlyHistory(): TxHistory {
  const requireProfile = async (): Promise<never> => {
    throw new Declined(NO_WALLET_CORE);
  };
  return {
    where: "disabled",
    ready: requireProfile,
    track: requireProfile,
    record: requireProfile,
    list: async () => null,
    close: () => {},
  };
}

const isWrongPin = (msg: string) => /passphrase|decrypt|wrong|invalid|pin/i.test(msg);

/** The approval: the PIN, checked by the Rust wallet core, and returned. Enter (empty) cancels; three wrong PINs cancel. */
export async function approveWithPin(walletCore: Pick<LocalData, "call">, term: Terminal, wallet: string, label: string): Promise<string> {
  for (let i = 1; i <= MAX_PIN_TRIES; i++) {
    const pin = await term.askHidden(`PIN to ${label} (Enter to cancel): `);
    if (!pin) throw new Declined("cancelled: nothing was signed");
    try {
      await walletCore.call("wallet.unlock", { name: wallet, passphrase: pin });
      return pin;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!isWrongPin(msg)) throw e;
      console.log(i < MAX_PIN_TRIES ? "That PIN didn't work. Try again." : "That PIN didn't work.");
      await new Promise((r) => setTimeout(r, 1_000 * i)); // slows guessing at the keyboard
    }
  }
  throw new Declined("three wrong PINs: nothing was signed");
}

delete process.env.PAWS_OWS_PASSPHRASE;

/** Opens a wallet for preparation. */
export async function unlockWallet(walletCore: Pick<LocalData, "call">, term: Terminal, wallet: string): Promise<void> {
  await approveWithPin(walletCore, term, wallet, `open wallet '${wallet}'`);
}

/** Account 1 by default, or an explicitly selected account number, address or agent. */
export async function pickAccount(walletCore: Pick<LocalData, "call">, wallet: string, account: string | undefined): Promise<string> {
  const w = await walletCore.call<{ accounts: { index: number; name: string; address: string }[]; agent?: string | null }>("wallet.accounts", { name: wallet });
  if (!account) return w.accounts[0]!.address;
  if (account.toLowerCase() === "agent" || account.toLowerCase() === w.agent?.toLowerCase()) {
    if (!w.agent) throw new Error("Open the wallet with its PIN again to set up the Agent Account.");
    return w.agent;
  }
  if (/^0x[0-9a-fA-F]{40}$/.test(account)) {
    const a = w.accounts.find((x) => x.address.toLowerCase() === account.toLowerCase());
    if (!a) throw new Error(`wallet '${wallet}' has no account ${account}`);
    return a.address;
  }
  const n = Number(account);
  const a = Number.isInteger(n) ? w.accounts.find((x) => x.index === n - 1) : undefined;
  if (!a) throw new Error(`wallet '${wallet}' has no account #${account}`);
  return a.address;
}

// ---- send -----------------------------------------------------------------------------------------

export interface SendPreview {
  id: string;
  expiresAt: number;
  to: string;
  amount: string;
}

/**
 * Asks the PIN (Enter cancels; three wrong PINs cancel) and returns `sign`'s result with the right one,
 * and that PIN, for a second signature of the same approval (a swap after its token approval).
 */
export async function withPin<T>(term: Terminal, label: string, sign: (pin: string) => Promise<T>): Promise<{ result: T; pin: string }> {
  for (let i = 1; i <= MAX_PIN_TRIES; i++) {
    const pin = await term.askHidden(`PIN to ${label} (Enter to cancel): `);
    if (!pin) throw new Declined("cancelled: nothing was signed");
    try {
      return { result: await sign(pin), pin };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof Declined || !isWrongPin(msg)) throw e;
      console.log(i < MAX_PIN_TRIES ? "That PIN didn't work. Try again." : "That PIN didn't work.");
      await new Promise((r) => setTimeout(r, 1_000 * i)); // slows guessing at the keyboard
    }
  }
  throw new Declined("three wrong PINs: nothing was signed");
}

export const NO_WALLET_CORE = "sends are signed by the wallet core, which needs your encrypted local data: start without --no-storage";

/**
 * local data open? -> PIN -> the wallet core (Rust, via paws-storage) signs -> the sidecar verifies
 * the signed bytes again -> save -> broadcast. The PIN is used for this one signature and goes only to
 * the wallet core, never to the sidecar. Expired previews are refused (prepare again).
 */
export async function signAndSend(sc: Sidecar, term: Terminal, wallet: string, preview: SendPreview, history: TxHistory, expected?: ReviewExpectation): Promise<Outcome> {
  if (preview.expiresAt < Date.now() + 3_000) throw new Declined("the fee estimate expired before approval: prepare it again and review the new numbers");
  if (!history.signSend) throw new Declined(NO_WALLET_CORE);
  await history.ready(); // the app's rule: nothing is signed while local data is locked
  const signSend = history.signSend;
  let digest: string | undefined;
  let prepared: PreparedSend | undefined;
  if (expected && !history.reviewSend) throw new Declined("this payment needs the wallet core's review of the exact transaction");
  if (history.reviewSend) {
    const rev = await history.reviewSend({ wallet, id: preview.id, purpose: "send", ...(expected ? { expected } : {}) });
    printSigningReview(rev);
    if (!rev.signable) throw new Declined(rev.blockReasons[0] ?? "blocked by clear-signing review");
    digest = rev.digest;
  } else {
    prepared = await sc.call<PreparedSend>("internal.send.unsigned", { id: preview.id, wallet });
  }
  const { result: raw } = await withPin(term, "sign and send", (pin) => {
    if (preview.expiresAt < Date.now() + 3_000) throw new Declined("the fee estimate expired while waiting for the PIN: prepare it again");
    console.log("Signing…");
    return digest !== undefined
      ? signSend({ wallet, id: preview.id, digest, pin, purpose: "send" })
      : signSend({ ...prepared!, wallet, pin });
  });
  const signed = await sc.call<Signed>("internal.send.attachSigned", { id: preview.id, wallet, raw });
  await history.track("send", signed); // throws -> not broadcast
  console.log(`Saved to ${history.where}. Sending… ${signed.hash}`);
  const r = await sc.call<{ status: string; explorerUrl?: string; detail?: string; error?: string }>("send.broadcast", { id: preview.id });
  if (r.status === "rejected") {
    await history.record(signed.chainId, { hash: signed.hash, status: "dropped" });
    return { hash: signed.hash, chainId: signed.chainId, state: "rejected", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}), detail: r.error ?? r.detail ?? "" };
  }
  if (r.status === "unknown") return { hash: signed.hash, chainId: signed.chainId, state: "unclear", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}), detail: r.detail ?? "" };
  return { hash: signed.hash, chainId: signed.chainId, state: "pending", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}) };
}

/** Follows a send until confirmed or reverted (at most `seconds`), and records the receipt. */
export async function watchSend(sc: Sidecar, hash: string, history: TxHistory, chainId: string, seconds = 180): Promise<Outcome["state"]> {
  const until = Date.now() + seconds * 1000;
  let last = "";
  while (Date.now() < until) {
    const s = await sc.call<{ outcome: string; confirmations: number; required: number; blockNumber: string | null; blockHash: string | null }>("send.status", { hash }).catch(() => null);
    if (s) {
      const line = `${s.outcome} (${s.confirmations}/${s.required} confirmations)`;
      if (line !== last) console.log(`  ${line}`);
      last = line;
      if (s.outcome === "confirmed" || s.outcome === "reverted") {
        await history.record(chainId, { hash, status: s.outcome === "confirmed" ? "success" : "reverted", blockNumber: s.blockNumber, blockHash: s.blockHash });
        return s.outcome;
      }
      if (s.outcome === "replaced" || s.outcome === "dropped") return "unclear";
    }
    await new Promise((r) => setTimeout(r, 4_000));
  }
  return "pending";
}

// ---- swap -----------------------------------------------------------------------------------------

export interface SwapRequest {
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  slippageBps: number;
}

interface Prepared {
  id: string;
  execution?: "atomic";
  quote?: { tokenOut: { symbol: string }; minimumAmountOutRaw: string };
  needsApproval: boolean;
  simulated: boolean;
  simulationError: string | null;
}

/** One swap step signed by the wallet core (which checks the calldata, router and recipient itself), then verified again by the sidecar. */
async function signSwapStep(sc: Sidecar, history: TxHistory, wallet: string, prepared: Prepared, step: "approve" | "swap", pin: string, reviewedDigest?: string): Promise<Signed> {
  if (!history.signSend) throw new Declined(NO_WALLET_CORE);
  if (reviewedDigest !== undefined) {
    const raw = await history.signSend({ wallet, id: prepared.id, digest: reviewedDigest, pin, purpose: step });
    return sc.call<Signed>("internal.swap.attachSigned", { id: prepared.id, step, raw });
  }
  if (history.reviewSend) {
    const rev = await history.reviewSend({ wallet, id: prepared.id, purpose: step });
    printSigningReview(rev);
    if (!rev.signable) throw new Declined(rev.blockReasons[0] ?? "blocked by clear-signing review");
    const raw = await history.signSend({ wallet, id: prepared.id, digest: rev.digest, pin, purpose: step });
    return sc.call<Signed>("internal.swap.attachSigned", { id: prepared.id, step, raw });
  }
  const unsigned = await sc.call<PreparedSend>("internal.swap.unsigned", { id: prepared.id, step });
  const raw = await history.signSend({ ...unsigned, wallet, pin, purpose: step });
  return sc.call<Signed>("internal.swap.attachSigned", { id: prepared.id, step, raw });
}

/** Saves a signed step, then broadcasts exactly it, once. */
async function sendSwapStep(sc: Sidecar, prepared: Prepared, step: "approve" | "swap", signed: Signed, history: TxHistory) {
  await history.track(`swap.${step}`, signed); // throws -> not broadcast
  console.log(`${step === "approve" ? "Approving" : "Swapping"}… ${signed.hash}`);
  const sent = await sc.call<{ status: "success" | "reverted" | "pending" | "unknown"; explorerUrl?: string; error?: string; blockNumber: string | null; blockHash: string | null }>("swap.broadcast", { id: prepared.id, step });
  await history.record(signed.chainId, { hash: signed.hash, status: sent.status, blockNumber: sent.blockNumber, blockHash: sent.blockHash });
  return sent;
}

/**
 * The Swap screen's approval: PIN -> prepare + simulate -> (exact-amount token approval, if needed,
 * and wait for it) -> sign -> save -> broadcast. The sidecar enforces slippage and the USD cap and
 * refuses anything that fails simulation. `prepared` skips the first prepare (a draft from chat).
 */
export async function approveSwap(sc: Sidecar, term: Terminal, wallet: string, from: string, req: SwapRequest, history: TxHistory, prepared?: Prepared, wait = false): Promise<Outcome> {
  if (!history.signSend) throw new Declined(NO_WALLET_CORE);
  await history.ready(); // the app's rule: nothing is signed while local data is locked
  let p = prepared ?? (console.log("Preparing and simulating…"), await sc.call<Prepared>("swap.prepare", { ...req, wallet, from }));
  if (p.execution === "atomic") {
    const core = history.wallet;
    if (!core || !p.simulated || !p.quote?.minimumAmountOutRaw) throw new Declined("Prepare the atomic swap again with the wallet unlocked.");
    const id = p.id;
    const source = "From your swap request";
    const expected = { token: { value: req.tokenIn, source }, amount: { value: req.amountIn, source }, tokenOut: { value: req.tokenOut, source } };
    const review = await core.call<SigningReview>("wallet.reviewBatch", { wallet, id, expected });
    printSigningReview(review);
    if (!review.signable) throw new Declined(review.blockReasons[0] ?? "blocked by clear-signing review");
    const { result: signed } = await withPin(term, "sign and swap", (pin) =>
      core.call<Signed>("wallet.batchSign", { wallet, id, digest: review.digest, pin }));
    await history.track("swap", signed);
    const sent = await sc.call<{ status: "submitted" | "already-known" | "unknown" | "rejected"; explorerUrl?: string; detail?: string }>("batch.broadcast", { id });
    const result = { hash: signed.hash, chainId: signed.chainId, explorerUrl: sent.explorerUrl };
    if (sent.status === "rejected") {
      await history.record(signed.chainId, { hash: signed.hash, status: "dropped" });
      return { ...result, state: "rejected", detail: sent.detail };
    }
    const tokenOut = p.quote.tokenOut.symbol;
    const until = Date.now() + (wait ? 60_000 : 0);
    if (wait) console.log("Checking the swap output for " + signed.hash + "…");
    do {
      const checked = await sc.call<TxState & { amountOutRaw?: string }>("swap.atomicStatus", {
        hash: signed.hash,
      }).catch(() => null);
      if (checked?.hash.toLowerCase() === signed.hash.toLowerCase() && checked.status === "reverted") {
        await history.record(signed.chainId, checked);
        return { ...result, state: "reverted" };
      }
      if (checked?.hash.toLowerCase() === signed.hash.toLowerCase() && checked.status === "success" && checked.amountOutRaw) {
        await history.record(signed.chainId, checked);
        return { ...result, state: "confirmed", detail: "Received " + formatUnits(BigInt(checked.amountOutRaw), 18) + " " + tokenOut + "." };
      }
      if (Date.now() < until) await new Promise((done) => setTimeout(done, 4000));
    } while (Date.now() < until);
    return { hash: signed.hash, chainId: signed.chainId, state: sent.status === "submitted" || sent.status === "already-known" ? "pending" : "unclear",
      ...(sent.explorerUrl ? { explorerUrl: sent.explorerUrl } : {}), detail: sent.detail ?? "Swap output is still unverified." };
  }
  let pin: string | null = null;
  if (p.needsApproval) {
    const approval = p;
    let approvalDigest: string | undefined;
    if (history.reviewSend) {
      const rev = await history.reviewSend({ wallet, id: approval.id, purpose: "approve" });
      printSigningReview(rev);
      if (!rev.signable) throw new Declined(rev.blockReasons[0] ?? "blocked by clear-signing review");
      approvalDigest = rev.digest;
    }
    const first = await withPin(term, "sign and swap", (entered) => {
      console.log(`Approving exactly ${req.amountIn} ${req.tokenIn} for this swap…`);
      return signSwapStep(sc, history, wallet, approval, "approve", entered, approvalDigest);
    });
    pin = first.pin;
    const sent = await sendSwapStep(sc, p, "approve", first.result, history);
    if (sent.status !== "success") throw new Error(`the token approval ${sent.status === "reverted" ? "failed on chain" : "didn't confirm"}${sent.error ? ` (${sent.error})` : ""}; the swap wasn't sent`);
    console.log("Approval confirmed. Checking the swap…");
    p = await sc.call<Prepared>("swap.simulate", { id: approval.id, wallet, from });
  }
  if (!p.simulated) throw new Error(`the swap failed its simulation, so it wasn't sent${p.simulationError ? `: ${p.simulationError}` : ""}`);
  const swap = p;
  let swapDigest: string | undefined;
  if (history.reviewSend) {
    const rev = await history.reviewSend({ wallet, id: swap.id, purpose: "swap" });
    printSigningReview(rev);
    if (!rev.signable) throw new Declined(rev.blockReasons[0] ?? "blocked by clear-signing review");
    swapDigest = rev.digest;
  }
  // the PIN from the approval step if there was one (the same approval), else asked now
  const signed = pin !== null ? await signSwapStep(sc, history, wallet, swap, "swap", pin, swapDigest) : (await withPin(term, "sign and swap", (entered) => signSwapStep(sc, history, wallet, swap, "swap", entered, swapDigest))).result;
  const sent = await sendSwapStep(sc, swap, "swap", signed, history);
  const state: Outcome["state"] = sent.status === "success" ? "confirmed" : sent.status === "reverted" ? "reverted" : sent.status === "pending" ? "pending" : "unclear";
  return { hash: signed.hash, chainId: signed.chainId, state, ...(sent.explorerUrl ? { explorerUrl: sent.explorerUrl } : {}), ...(sent.error ? { detail: sent.error } : {}) };
}

export function printOutcome(o: Outcome): void {
  console.log(`\nResult: ${o.state}  ${clean(o.hash)}`);
  if (o.explorerUrl) console.log(`  ${clean(o.explorerUrl)}`);
  if (o.detail) console.log(`  ${clean(o.detail)}`);
  if (o.state === "unclear") console.log("  It may or may not have reached the network. It will not be signed again; check it with: pnpm harness tx <hash>");
}
