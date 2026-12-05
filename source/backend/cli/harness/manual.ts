/**
 * The app's manual Send / Swap / Quote flows (no LLM), shared by `pnpm harness send|swap|quote` and
 * the interactive session's /send, /swap and /quote. Plus signDraft: what happens when the pipeline
 * hands back a draft. Every signature goes through actions.ts (PIN at the review card).
 */
import { supportsAtomicSwapPair } from "../../src/tx/policy";
import type { HarnessResponse } from "../../src/schemas/harness";
import { approveSwap, Declined, printOutcome, signAndSend, watchSend, withPin, type Outcome, type SwapRequest } from "./actions";
import { clean, printSigningReview, printTable } from "./render";
import type { SigningReview_Serialize as SigningReview } from "../../src/platform/bindings";
import type { Sidecar } from "./sidecar";
import type { TxHistory } from "./storage";
import type { Terminal } from "./terminal";

export interface QuoteView {
  tokenIn: { symbol: string };
  tokenOut: { symbol: string };
  amountIn: string;
  amountOut: string;
  minimumAmountOut: string;
  price: string;
  priceImpactPct: number | null;
  slippageBps: number;
  best: { name: string; feePct: number };
  routes: unknown[];
}

export function quoteRows(q: QuoteView): [string, string][] {
  return [
    ["You pay", `${q.amountIn} ${q.tokenIn.symbol}`],
    ["You get (expected)", `${q.amountOut} ${q.tokenOut.symbol}`],
    ["Minimum received", `${q.minimumAmountOut} ${q.tokenOut.symbol}  (slippage ${q.slippageBps / 100}%)`],
    ["Price", q.price],
    ["Price impact", q.priceImpactPct === null ? "-" : `${q.priceImpactPct.toFixed(2)}%`],
    ["Best route", `${q.best.name} (fee ${q.best.feePct}%), ${q.routes.length} route(s) compared`],
  ];
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const AMOUNT = /^(?:\d+\.?\d*|\.\d+)$/;
const SYMBOL = /^[A-Za-z0-9]{1,11}$/;

/** Checks a manual swap's inputs before anything is sent to the sidecar. */
export function swapRequest(tokenIn: string, tokenOut: string, amountIn: string, slippageBps = 50): SwapRequest {
  if (!SYMBOL.test(tokenIn) || !SYMBOL.test(tokenOut)) throw new Error("tokens are symbols like ETH, USDC, DAI");
  if (!AMOUNT.test(amountIn) || Number(amountIn) <= 0) throw new Error("the amount is a positive decimal number, e.g. 0.001");
  if (!Number.isInteger(slippageBps) || slippageBps < 1) throw new Error("slippage is a whole number of basis points (50 = 0.5%)");
  return { tokenIn: tokenIn.toUpperCase(), tokenOut: tokenOut.toUpperCase(), amountIn, slippageBps };
}

interface PreparedSend {
  id: string;
  expiresAt: number;
  to: string;
  amount: string;
  balance: string;
  estimatedFee: string;
  maxTotal: string;
  warnings: string[];
}

/** Send screen: prepare + simulate (nothing signed) -> review card -> PIN -> sign -> save -> broadcast. */
export async function manualSend(sc: Sidecar, term: Terminal, wallet: string, from: string, to: string, amount: string, wait: boolean, history: TxHistory): Promise<Outcome> {
  if (!ADDRESS.test(to)) throw new Error("the recipient is a 0x address (40 hex characters)");
  if (!AMOUNT.test(amount) || Number(amount) <= 0) throw new Error("the amount is a positive decimal number of ETH, e.g. 0.001");
  console.log("Preparing (nothing is signed yet)…");
  const p = await sc.call<PreparedSend>("send.prepare", { wallet, from, to, amount });
  printTable('REVIEW: "Sign and send"', [
    ["From", from],
    ["To", p.to],
    ["Amount", `${p.amount} ETH`],
    ["Balance", `${p.balance} ETH`],
    ["Estimated fee", `${p.estimatedFee} ETH`],
    ["Maximum total", `${p.maxTotal} ETH`],
    ...p.warnings.map((w): [string, string] => ["WARNING", w]),
  ]);
  const out = await signAndSend(sc, term, wallet, p, history);
  printOutcome(out);
  if (out.state === "pending" && wait) await watchSend(sc, out.hash, history, out.chainId);
  return out;
}

/** Swap screen: quote (the review card) -> PIN -> prepare + simulate -> (exact approval) -> sign -> broadcast. */
export async function manualSwap(sc: Sidecar, term: Terminal, wallet: string, from: string, req: SwapRequest, history: TxHistory, wait = true): Promise<Outcome> {
  const walletView = await history.wallet?.call<{ agent?: string | null }>("wallet.accounts", { name: wallet });
  if (walletView?.agent?.toLowerCase() !== from.toLowerCase() || !supportsAtomicSwapPair(req.tokenIn, req.tokenOut)) {
    const q = await sc.call<QuoteView>("swap.quote", { ...req, from });
    printTable('REVIEW: "Sign and swap"', [["From", from], ...quoteRows(q)]);
  }
  const out = await approveSwap(sc, term, wallet, from, req, history, undefined, wait);
  printOutcome(out);
  return out;
}

export async function transactionStatus(sc: Sidecar, hash: string): Promise<unknown> {
  const swap = await sc.call<unknown>("swap.atomicStatus", { hash });
  return swap ?? sc.call("send.status", { hash });
}

export async function printQuote(sc: Sidecar, req: SwapRequest): Promise<void> {
  printTable("QUOTE (read-only)", quoteRows(await sc.call<QuoteView>("swap.quote", req)));
}

/** A draft from the pipeline: its review card was printed; your PIN signs it, Enter cancels. */
export async function signDraft(sc: Sidecar, term: Terminal, r: Extract<HarnessResponse, { kind: "draft" }>, ctx: { wallet: string; from: string }, wait: boolean, history: TxHistory): Promise<void> {
  try {
    if (r.draft.kind === "send") {
      const out = await signAndSend(sc, term, ctx.wallet, r.draft.preview, history);
      printOutcome(out);
      if (out.state === "pending" && wait) await watchSend(sc, out.hash, history, out.chainId);
    } else if (r.draft.kind === "swap") {
      const q = r.draft.preview.quote;
      const req: SwapRequest = { tokenIn: q.tokenIn.symbol, tokenOut: q.tokenOut.symbol, amountIn: q.amountIn, slippageBps: q.slippageBps };
      printOutcome(await approveSwap(sc, term, ctx.wallet, ctx.from, req, history, r.draft.preview, wait));
    } else {
      console.log("Batch drafts must be signed in the desktop app or via `pnpm harness batch`.");
    }
  } catch (e) {
    console.log(e instanceof Declined ? `Cancelled: ${clean(e.message)}` : `Not sent: ${clean(e instanceof Error ? e.message : String(e))}`);
  }
}

/** One payment of `pnpm harness pay`: `<0x address>=<amount>[:<TOKEN>]`, the amount "0.01" or "70%" (of what's left). */
export function paySpec(text: string): { recipient: { address: string }; asset: string; amount: { fixed: string } | { percent: string } } {
  const m = /^(0x[0-9a-fA-F]{40})=(\d+(?:\.\d+)?)(%)?(?::([A-Za-z0-9]{1,11}))?$/.exec(text.trim());
  if (!m) throw new Error(`"${text}" isn't a payment: write <0x address>=<amount> or <0x address>=<percent>%, optionally :<TOKEN>`);
  return { recipient: { address: m[1]! }, asset: (m[4] ?? "ETH").toUpperCase(), amount: m[3] ? { percent: m[2]! } : { fixed: m[2]! } };
}

export interface PreparedBatchView {
  id: string;
  from: string;
  kind: "plain" | "upgrade" | "revoke";
  expiresAt: number;
  snapshot: { block: string };
  feeReserveWei: string;
  payments: { to: string; asset: string; amount: string; how: string }[];
  totals: Record<string, string>;
  publicRecipients: string[];
}

/**
 * Pay several addresses in one all-or-nothing transaction: the wallet core resolves the payments and
 * Node prepares and simulates them (nothing signed) -> review -> PIN -> the wallet core works every
 * amount out again and signs -> save -> broadcast. Always from the wallet's agent account, which the
 * wallet core picks (derived from the wallet's root); its first batch also upgrades it (EIP-7702).
 */
export async function manualPay(sc: Sidecar, term: Terminal, wallet: string, specs: string[], wait: boolean, history: TxHistory, opts: { stealth?: boolean } = {}): Promise<Outcome> {
  const payments = specs.map(paySpec);
  if (!history.wallet) throw new Declined("batch payments need the wallet core (run without --no-storage)");
  const core = history.wallet;
  await sc.rpcReady(); // wallet.batchPrepare reaches the chain through the wallet core, not sc.call
  console.log(opts.stealth ? "Preparing the stealth batch (looking up registry entries; nothing is signed yet)…" : "Preparing the batch (nothing is signed yet)…");
  const p = await core.call<PreparedBatchView>("wallet.batchPrepare", { wallet, payments, ...(opts.stealth ? { stealth: true } : {}) });
  printTable(`REVIEW: pay ${p.payments.length} in one${opts.stealth ? " stealth" : ""} transaction, all or nothing`, [
    ["From", `${p.from} (agent account)`],
    ...p.payments.map((x, i): [string, string] => [`${i + 1}. ${x.to}`, `${x.amount} ${x.asset === "ETH" ? "wei" : `units of ${x.asset}`} (${x.how})`]),
    ...Object.entries(p.totals).map(([asset, total]): [string, string] => [`Total ${asset === "ETH" ? "ETH (wei)" : asset}`, total]),
    ["Most it can pay in fees (wei)", p.feeReserveWei],
    ["Balance snapshot", `block ${p.snapshot.block}`],
    [
      "Made public together",
      opts.stealth
        ? `${p.publicRecipients.length} one-time stealth address(es) + ERC-5564 announcements (linked to this agent account in one transaction)`
        : `${p.publicRecipients.length} recipient(s), linked to this account in one transaction`,
    ],
    ...(p.kind === "upgrade" ? [["Account upgrade", "first batch: this account is also delegated to MetaMask's batch contract (EIP-7702)"] as [string, string]] : []),
  ]);
  return signAndSendBatch(sc, term, core, wallet, p, opts.stealth ? "sign stealth batch" : "sign and pay", wait, history);
}

/**
 * `pnpm harness unbatch`: undo the account's batch upgrade, so it is a plain account again (an
 * EIP-7702 authorization to the zero address). Signed and sent like a batch; pays no one.
 */
export async function manualUnbatch(sc: Sidecar, term: Terminal, wallet: string, from: string, wait: boolean, history: TxHistory): Promise<Outcome> {
  if (!history.wallet) throw new Declined("undoing the upgrade needs the wallet core (run without --no-storage)");
  const core = history.wallet;
  await sc.rpcReady();
  console.log("Preparing (nothing is signed yet)…");
  const p = await core.call<PreparedBatchView>("wallet.batchRevoke", { wallet, from });
  printTable("REVIEW: undo this account's batch upgrade", [
    ["Account", from],
    ["What it does", "removes the delegation to MetaMask's batch contract (EIP-7702): a plain account again, no batches until the next upgrade"],
    ["Pays", "no one"],
    ["Most it can pay in fees (wei)", p.feeReserveWei],
  ]);
  return signAndSendBatch(sc, term, core, wallet, p, "sign and undo the upgrade", wait, history);
}

async function signAndSendBatch(sc: Sidecar, term: Terminal, core: NonNullable<TxHistory["wallet"]>, wallet: string, p: PreparedBatchView, verb: string, wait: boolean, history: TxHistory): Promise<Outcome> {
  await history.ready();
  const review = await core.call<SigningReview>("wallet.reviewBatch", { wallet, id: p.id });
  printSigningReview(review);
  if (!review.signable) throw new Declined(review.blockReasons[0] ?? "blocked by clear-signing review");
  const { result: signed } = await withPin(term, verb, (pin) => {
    if (p.expiresAt < Date.now() + 3_000) throw new Declined("the approval expired: prepare it again and review the new numbers");
    console.log("Signing…");
    return core.call<{ hash: string; from: string; nonce: number; chainId: string }>("wallet.batchSign", { wallet, id: p.id, digest: review.digest, pin });
  });
  await history.track("batch", signed);
  console.log(`Saved to ${history.where}. Sending… ${signed.hash}`);
  const r = await sc.call<{ status: string; explorerUrl?: string; detail?: string; error?: string }>("batch.broadcast", { id: p.id });
  const out: Outcome =
    r.status === "rejected"
      ? { hash: signed.hash, chainId: signed.chainId, state: "rejected", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}), detail: r.error ?? r.detail ?? "" }
      : r.status === "unknown"
        ? { hash: signed.hash, chainId: signed.chainId, state: "unclear", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}), detail: r.detail ?? "" }
        : { hash: signed.hash, chainId: signed.chainId, state: "pending", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}) };
  if (out.state === "rejected") await history.record(signed.chainId, { hash: signed.hash, status: "dropped" });
  printOutcome(out);
  if (out.state === "pending" && wait) await watchSend(sc, out.hash, history, out.chainId);
  return out;
}

