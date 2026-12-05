/**
 * Real Send / Swap for the action flows (desktop app), on the Node bridge methods. Components never call `call()` / `native()` directly.
 *
 * Every send and swap follows the same contract:
 *   1. The Rust wallet core checks the PIN the user just typed for each signature.
 *   2. Local data must be unlocked, because…
 *   3. …the signed transaction's hash is saved to tracked_transactions BEFORE it is broadcast
 *      (schema/README.md): nothing is broadcast unless it can be found again.
 *   4. Broadcast exactly the signed bytes; an unclear result is never re-signed.
 * Next to the hash, the amount, token and recipient the user approved are saved for Transaction
 * history (features/history). Failing to save those doesn't stop the send: the row just lacks them.
 * A spending bucket the user picked (AppTxContext) is filed the same way, after the hash is tracked
 * and before broadcast; it never reaches prepare, review or sign, and failing to save it doesn't stop
 * the send either: the outcome says so (`bucket.saved`).
 * A prepared send expires (`expiresAt`): it is prepared again and shown again, never re-signed.
 */
import {
  call,
  native,
  recordState,
  reviewBatch,
  reviewSend,
  reviewSwapStep,
  type BatchPreview,
  type BatchSigned,
  type BroadcastResult,
  type Prepared,
  type Quote,
  type ReviewExpectation,
  type SendBroadcast,
  type SendPreview,
  type SendSigned,
  type SendStatus,
  type SigningReview,
  type SignedStep,
  type Status,
} from "@/lib/backend";
import { assignTransactionBucket } from "@/features/buckets";
import { saveTxDetails, type TxDetails } from "@/features/history";
import { walletApi } from "@/features/wallet";
import { formatWeiToEth } from "./format";

/** Who started a transaction, as saved for Transaction history: you (Send / Swap screens) or Mittens (chat). */
type Initiator = TxDetails["initiator"];

/**
 * App-level choices that go with a transaction but are never part of it: nothing here is passed to
 * prepare, review, sign or broadcast, so the signed bytes are the same with or without them.
 */
export interface AppTxContext {
  /** A spending bucket (features/buckets) to file the transaction under once its hash is tracked. */
  bucketId?: string;
}

/** Whether the picked bucket was filed. `saved: false` leaves the transaction uncategorised (it was still sent). */
export type BucketSave = { id: string; saved: true } | { id: string; saved: false; error: string };

/** The real wallet a flow acts for, and what to do once a transaction settles (reload balances). */
export interface RealContext {
  walletId: string;
  isAgent?: boolean;
  onSettled: () => void;
}

/** What a finished send or swap reports to the success screen. */
export interface TxOutcome {
  hash: string;
  chainId: string;
  explorerUrl: string;
  /** "pending": accepted by the network, not in a block yet. "unclear": may or may not have reached it. */
  state: "pending" | "confirmed" | "reverted" | "rejected" | "unclear";
  detail?: string;
  /** Set when `send.sign` issued a gift (`params.gift` was passed). */
  giftDigest?: string;
  /** Set when a bucket was picked: whether it was filed. */
  bucket?: BucketSave;
  atomicSwap?: { from: string; tokenOut: string; minimumAmountOutRaw: string; details: TxDetails };
}

/** Local data (where every transaction is saved before broadcast) isn't open. Welcome back opens it. */
export const LOCAL_DATA_LOCKED = "Local data is locked, so nothing was sent. Open the app from Welcome back with your device password.";

export const backendStatus = () => call<Status>("status");

/** Sepolia block explorer (the only chain PAWS runs on). */
const explorerTx = (hash: string) => `https://sepolia.etherscan.io/tx/${hash}`;

/** Local data must be open: every transaction is saved there before broadcast, and the wallet core's keys live there. */
async function checkStorage(): Promise<void> {
  const storage = await native<{ unlocked: boolean }>("storage_status");
  if (!storage.unlocked) throw new Error(LOCAL_DATA_LOCKED);
}

/** A wallet-core signature with this PIN (used once); a wrong PIN reads as the familiar message. */
async function signWithPin<T>(method: "send.sign" | "swap.sign" | "batch.sign", params: Record<string, unknown>, pin: string): Promise<T> {
  try {
    return await call<T>(method, { ...params, pin });
  } catch (e) {
    const msg = walletApi.errorMessage(e);
    throw new Error(/wrong pin/i.test(msg) ? "That PIN didn't work. Try again." : msg);
  }
}

/**
 * Saves the signed transaction's hash (required: nothing is broadcast untracked), then its details and
 * the picked bucket (best-effort). The bucket is filed under the hash and chain the signer returned,
 * only after that hash is tracked; Rust refuses an untracked one.
 */
async function track(chainId: string, hash: string, from: string, nonce: string, details: TxDetails, bucketId?: string): Promise<BucketSave | undefined> {
  try {
    await native("track_transaction", { chainId, txHash: hash, accountAddress: from, nonce });
  } catch (e) {
    throw new Error(`Not sent: it couldn't be saved to your history (${walletApi.errorMessage(e)}).`);
  }
  await saveTxDetails(chainId, hash, details).catch(() => {}); // the history row then shows without them
  if (!bucketId) return undefined;
  return assignTransactionBucket(chainId, hash, bucketId).then(
    (): BucketSave => ({ id: bucketId, saved: true }),
    (e: unknown): BucketSave => ({ id: bucketId, saved: false, error: walletApi.errorMessage(e) }),
  );
}

// ---------------------------------------------------------------- send (native ETH)

/** Builds, checks and simulates an ETH or verified ERC-20 send. Nothing is signed (the wallet core signs on approval). */
export const prepareSend = (walletId: string, from: string, to: string, amount: string, token?: string, enforcePolicy?: boolean) =>
  call<SendPreview>("send.prepare", {
    wallet: walletId,
    from,
    to: to.trim(),
    amount: amount.trim(),
    ...(token && token.trim() && token.trim().toUpperCase() !== "ETH" ? { token: token.trim().toUpperCase() } : {}),
    ...(enforcePolicy ? { enforcePolicy: true } : {}),
  });

/** The address an ENS name points to on Sepolia (ENS's Universal Resolver, verified), or null. Read-only. */
export const lookupEnsName = (name: string) => call<string | null>("network.resolveEns", { name: name.trim() });

export interface BatchRecipientInput {
  name?: string;
  address: string;
  /** An ENS recipient: a batch pays its address (its review shows addresses, not the name). */
  ens?: string;
}

/** Whether Settings → Stealth payments is on. Unreadable settings count as off: payments then go as typed. */
async function stealthPaymentsOn(): Promise<boolean> {
  try {
    const rows = await native<{ key: string; valueJson: string }[]>("safety_prefs_get");
    return rows.some((r) => r.key === "stealth_payments" && r.valueJson === "true");
  } catch {
    return false;
  }
}

/**
 * Builds, checks and simulates a batch payment sending one fixed amount to multiple saved contacts.
 * With Stealth payments on, each payment goes to a fresh stealth address of its contact (Rust refuses a
 * contact that has no registered one, or a recipient that isn't a saved contact).
 */
export const prepareBatchPayments = async (walletId: string, recipients: readonly BatchRecipientInput[], asset: string, amountEach: string) =>
  call<BatchPreview>("batch.prepare", {
    wallet: walletId,
    payments: recipients.map((r) => ({
      recipient: r.name && r.name !== "Address" && !r.ens ? { contact: r.name } : { address: r.address },
      asset,
      amount: { fixed: amountEach.trim() },
    })),
    ...((await stealthPaymentsOn()) ? { stealth: true } : {}),
  });

/**
 * What the user typed on the Send screen. Rust checks each value against the decoded bytes ("You
 * asked") and blocks the review on any mismatch; `source` is only shown, never trusted.
 */
export interface SendAsked {
  to: string;
  amount: string;
  token: string;
  /** Picked from the address book: Rust then requires the address to be a saved contact. */
  savedContact: boolean;
}

export const sendExpectation = (a: SendAsked): ReviewExpectation => ({
  recipient: { value: a.to, source: a.savedContact ? "Saved contact" : "Typed on the Send screen" },
  amount: { value: a.amount, source: "Send screen" },
  token: { value: a.token, source: "Send screen" },
});

export const prepareSendReview = (walletId: string, id: string, asked: SendAsked) => reviewSend(walletId, id, sendExpectation(asked));
/** A batch has one amount per recipient, so only its token is checked against the bytes. */
export const prepareBatchReview = (walletId: string, id: string, token: string) =>
  reviewBatch(walletId, id, { token: { value: token, source: "Send screen" } });

/** Checks PIN, signs, tracks, and broadcasts a prepared batch payment once. */
export async function approveBatchPayments(
  walletId: string,
  preview: Pick<BatchPreview, "id" | "expiresAt">,
  summary: { amountTotal: string; token: string; recipientLabel: string },
  pin: string,
  onStep: (s: string) => void,
  initiator: Initiator = "you",
  reviewedDigest: string,
  app: AppTxContext = {},
): Promise<TxOutcome> {
  if (preview.expiresAt < Date.now() + 3_000) throw new ExpiredError();
  await checkStorage();
  onStep("Checking your PIN and signing batch…");
  const signed = await signWithPin<BatchSigned>("batch.sign", { id: preview.id, wallet: walletId, digest: reviewedDigest }, pin);
  const bucket = await track(
    signed.chainId,
    signed.hash,
    signed.from,
    String(signed.nonce),
    { kind: "send", amount: summary.amountTotal, token: summary.token, recipient: summary.recipientLabel, initiator },
    app.bucketId,
  );
  const labels = bucket ? { bucket } : {};
  onStep("Sending batch…");
  const r = await call<SendBroadcast>("batch.broadcast", { id: preview.id });
  if (r.status === "rejected") {
    await native("update_tracked_transaction", { chainId: signed.chainId, txHash: signed.hash, status: "dropped", blockNumber: null, blockHash: null, receiptStatus: null }).catch(() => {});
    return { hash: signed.hash, chainId: signed.chainId, explorerUrl: r.explorerUrl, state: "rejected", detail: r.error ?? r.detail, ...labels };
  }
  if (r.status === "unknown") return { hash: signed.hash, chainId: signed.chainId, explorerUrl: r.explorerUrl, state: "unclear", detail: r.detail, ...labels };
  return { hash: signed.hash, chainId: signed.chainId, explorerUrl: r.explorerUrl, state: "pending", ...labels };
}

/** Thrown when the preview ran out before approval: prepare again and show the new numbers. */
export class ExpiredError extends Error {
  constructor() {
    super("The fee estimate expired. Check the updated numbers and approve again.");
    this.name = "ExpiredError";
  }
}

/**
 * The wallet core checks the PIN and spending policy before signing the prepared send's ID
 * from the Send screen or a Mittens draft. Save the hash before broadcasting once.
 */
export async function approveSend(
  walletId: string,
  preview: Pick<SendPreview, "id" | "to" | "amount" | "expiresAt">,
  pin: string,
  onStep: (s: string) => void,
  initiator: Initiator = "you",
  reviewedDigest: string,
  document?: { sessionId: string; docKey: string },
  gift?: { protect: boolean },
  app: AppTxContext = {},
): Promise<TxOutcome> {
  if (preview.expiresAt < Date.now() + 3_000) throw new ExpiredError();
  await checkStorage();
  onStep("Checking your PIN and signing…");
  // A payment from an attached invoice: Rust signs only an id it prepared for that invoice's payee (§2.2.10).
  const signed = await signWithPin<SendSigned>(
    "send.sign",
    {
      id: preview.id,
      wallet: walletId,
      digest: reviewedDigest,
      ...(document ? { document } : {}),
      ...(gift ? { gift } : {}),
    },
    pin,
  );
  const bucket = await track(signed.chainId, signed.hash, signed.from, signed.nonce, { kind: "send", amount: preview.amount, token: "ETH", recipient: preview.to, initiator }, app.bucketId);
  const labels = bucket ? { bucket } : {};
  onStep("Sending…");
  const r = await call<SendBroadcast>("send.broadcast", { id: preview.id });
  if (r.status === "rejected") {
    await native("update_tracked_transaction", { chainId: signed.chainId, txHash: signed.hash, status: "dropped", blockNumber: null, blockHash: null, receiptStatus: null }).catch(() => {});
    return { hash: signed.hash, chainId: signed.chainId, explorerUrl: r.explorerUrl, state: "rejected", detail: r.error ?? r.detail, ...labels };
  }
  const giftDigest = signed.gift?.digest;
  const extra = { ...(giftDigest ? { giftDigest } : {}), ...labels };
  if (r.status === "unknown") return { hash: signed.hash, chainId: signed.chainId, explorerUrl: r.explorerUrl, state: "unclear", detail: r.detail, ...extra };
  return { hash: signed.hash, chainId: signed.chainId, explorerUrl: r.explorerUrl, state: "pending", ...extra };
}

/**
 * Follows a sent transaction (a send or a swap: send.status looks it up by hash) until it is
 * confirmed or reverted, at most 3 minutes, recording the result in tracked_transactions. Checks
 * every 4 s and calls `onUpdate` after each check: "pending" with what the chain says so far (in the
 * mempool, or in a block with its confirmations; progressLine() in format.ts), then the final state.
 */
export async function watchTx(out: TxOutcome, onUpdate: (state: TxOutcome["state"], s: SendStatus | null, actualSwapOutput?: string) => void, isActive: () => boolean): Promise<void> {
  const until = Date.now() + 180_000;
  let hash = out.hash;
  while (Date.now() < until && isActive()) {
    if (out.atomicSwap) {
      const { details, ...terms } = out.atomicSwap;
      const status = await call<{ status: BroadcastResult["status"]; hash: string; blockNumber: string | null; blockHash: string | null; amountOutRaw?: string }>(
        "swap.atomicStatus", { hash },
      ).catch(() => null);
      const amountRaw = status?.status === "success" && /^[1-9]\d*$/.test(status.amountOutRaw ?? "") ? status.amountOutRaw : undefined;
      if (status?.hash.toLowerCase() === hash.toLowerCase() && status.blockNumber && status.blockHash
        && (status.status === "reverted" || (amountRaw && BigInt(amountRaw) >= BigInt(terms.minimumAmountOutRaw)))) {
        await recordState(out.chainId, status).catch(() => {});
        if (status.status === "reverted") return onUpdate("reverted", null);
        const amount = formatWeiToEth(amountRaw!, 18);
        await Promise.resolve(saveTxDetails(out.chainId, hash, { ...details, received: { amount, token: terms.tokenOut } })).catch(() => {});
        return onUpdate("confirmed", null, amount);
      }
      await new Promise((done) => setTimeout(done, 4000));
      continue;
    }
    const s = await call<SendStatus>("send.status", { hash }).catch(() => null);
    // Sped up (same recipient, value and data under the same nonce): the payment is now that transaction.
    if (s?.replacement?.kind === "same") {
      hash = s.replacement.hash;
      continue;
    }
    if (s && (s.outcome === "confirmed" || s.outcome === "reverted")) {
      await recordState(out.chainId, { hash, status: s.outcome === "confirmed" ? "success" : "reverted", blockNumber: s.blockNumber, blockHash: s.blockHash }).catch(() => {});
      return onUpdate(s.outcome, s);
    }
    if (s && (s.outcome === "replaced" || s.outcome === "dropped")) return onUpdate("unclear", s);
    if (s) onUpdate("pending", s);
    await new Promise((done) => setTimeout(done, 4000));
  }
}

// ---------------------------------------------------------------- swap

export interface SwapRequest {
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  slippageBps: number;
  venues?: string[];
}

/** Best route and expected output. Read-only. */
export const quoteSwap = (req: SwapRequest, from: string) => call<Quote>("swap.quote", { ...req, from });

/** What history shows for a swap step: the approved input, and for the swap its quoted output. */
function swapDetails(prepared: Prepared, step: "approve" | "swap", from: string, initiator: Initiator): TxDetails {
  const q = prepared.quote;
  const base = { amount: q.amountIn, token: q.tokenIn.symbol, initiator };
  if (step === "approve") return { ...base, kind: "approve", recipient: prepared.approve?.spender ?? prepared.swap.to };
  return { ...base, kind: "swap", recipient: from, received: { amount: q.amountOut, token: q.tokenOut.symbol } };
}

async function signTrackBroadcast(
  walletId: string,
  from: string,
  prepared: Prepared,
  step: "approve" | "swap",
  pin: string,
  initiator: Initiator,
  reviewedDigest: string,
  onSigned?: (signed: SignedStep) => void,
): Promise<{ signed: SignedStep; sent: BroadcastResult }> {
  const signed = await signWithPin<SignedStep>("swap.sign", { id: prepared.id, step, wallet: walletId, from, digest: reviewedDigest }, pin);
  await track(signed.chainId, signed.hash, signed.from, signed.nonce, swapDetails(prepared, step, signed.from, initiator));
  onSigned?.(signed);
  const sent = await call<BroadcastResult>("swap.broadcast", { id: prepared.id, step });
  await recordState(signed.chainId, sent).catch(() => {}); // stays pending if unclear; reconciled later
  return { signed, sent };
}

/** A swap prepared on the Swap screen, with Rust's review of the step the next PIN signs. */
export interface SwapStepReview {
  prepared: Prepared;
  step: "approve" | "swap";
  review: SigningReview;
}

/**
 * Prepares and simulates the swap, then has Rust review the step to sign next: the token approval
 * (exactly this amount, to the selected router) if one is needed, else the swap itself. The review is
 * shown in the PIN dialog, and that PIN signs only the reviewed bytes.
 */
export async function reviewSwap(walletId: string, from: string, req: SwapRequest): Promise<SwapStepReview> {
  await checkStorage();
  const prepared = await call<Prepared>("swap.prepare", { ...req, wallet: walletId, from });
  const step = prepared.needsApproval ? "approve" : "swap";
  const expected = swapExpectation(req, step, from, prepared.quote.amountOut);
  const review = prepared.execution === "atomic"
    ? await reviewBatch(walletId, prepared.id, expected)
    : await reviewSwapStep(walletId, prepared.id, step, expected);
  return { prepared, step, review };
}

/**
 * What the user asked on the Swap screen, for Rust to check against the step's decoded bytes. The
 * approval must be for exactly the amount paid, in that token; the swap must pay that amount of
 * `tokenIn`, buy `tokenOut` and send it to the user's own account. The quote is shown as "about".
 */
export function swapExpectation(req: SwapRequest, step: "approve" | "swap", from: string, quotedOut: string): ReviewExpectation {
  const source = "Swap screen";
  const paid = { token: { value: req.tokenIn, source }, amount: { value: req.amountIn, source } };
  if (step === "approve") return paid;
  return { ...paid, tokenOut: { value: req.tokenOut, source }, recipient: { value: from, source: "Your account" }, quotedOut };
}

/** What signing one reviewed swap step led to. */
export type SwapStepResult = { kind: "next"; next: SwapStepReview } | { kind: "sent"; outcome: TxOutcome };

/**
 * Signs the reviewed step with `pin` (one PIN, one signature). After the approval confirms, the
 * existing prepared swap (`current.prepared.id`) is simulated and reviewed again (`next`), for the
 * user to check and approve with a second PIN against the same swap pair Rust remembered.
 */
export async function signSwapStep(
  walletId: string,
  from: string,
  req: SwapRequest,
  current: SwapStepReview,
  pin: string,
  onStep: (s: string) => void,
  /** The swap is signed and saved and is being sent: the screen can show "Swapping…" with its hash. */
  onSubmitted?: (pending: TxOutcome) => void,
): Promise<SwapStepResult> {
  if (current.step === "swap") return { kind: "sent", outcome: await sendSwap(walletId, from, current.prepared, pin, "you", onStep, current.review.digest, onSubmitted) };
  await approveToken(walletId, from, current.prepared, pin, "you", onStep, current.review.digest);
  onStep("Approval confirmed. Checking the swap…");
  const simulated = await call<Prepared>("swap.simulate", { id: current.prepared.id, wallet: walletId, from });
  await checkStorage();
  const review = await reviewSwapStep(walletId, simulated.id, "swap", swapExpectation(req, "swap", from, simulated.quote.amountOut));
  return { kind: "next", next: { prepared: simulated, step: "swap", review } };
}

/** What approving a swap Mittens prepared led to. */
export type SwapDraftResult = { kind: "sent"; outcome: TxOutcome } | { kind: "new_quote"; prepared: Prepared };

/**
 * Signs exactly the swap Mittens prepared (`prepared.id`), never a fresh quote. If the token needs
 * an approval first, that is sent and confirmed, and the same prepared swap is simulated and returned
 * unsigned (`new_quote`) for you to check and approve: what gets signed is always the paired swap.
 */
export async function approveSwapDraft(
  walletId: string,
  prepared: Prepared,
  pin: string,
  onStep: (s: string) => void,
  /** The digest of the review the user saw: only those bytes are signed. */
  reviewedDigest: string,
  /** The swap is signed, saved and being sent; the result comes once the network answers. */
  onSubmitted?: (pending: TxOutcome) => void,
): Promise<SwapDraftResult> {
  if (prepared.expiresAt < Date.now() + 3_000) throw new ExpiredError();
  await checkStorage();
  if (!prepared.needsApproval) return { kind: "sent", outcome: await sendSwap(walletId, prepared.from, prepared, pin, "mittens", onStep, reviewedDigest, onSubmitted) };

  await approveToken(walletId, prepared.from, prepared, pin, "mittens", onStep, reviewedDigest);
  onStep("Approval confirmed. Checking the swap…");
  const ready = await call<Prepared>("swap.simulate", { id: prepared.id, wallet: walletId, from: prepared.from });
  return { kind: "new_quote", prepared: ready };
}

/** Signs and sends the token approval for exactly this swap's amount, and waits for it to confirm. */
async function approveToken(
  walletId: string,
  from: string,
  prepared: Prepared,
  pin: string,
  initiator: Initiator,
  onStep: (s: string) => void,
  reviewedDigest: string,
): Promise<void> {
  onStep(`Approving exactly ${prepared.quote.amountIn} ${prepared.quote.tokenIn.symbol} for this swap…`);
  const { sent } = await signTrackBroadcast(walletId, from, prepared, "approve", pin, initiator, reviewedDigest);
  if (sent.status !== "success") {
    throw new Error(`The token approval ${sent.status === "reverted" ? "failed on chain" : "didn't confirm"}${sent.error ? ` (${sent.error})` : ""}. The swap wasn't sent.`);
  }
}

/** Signs, saves and broadcasts a prepared swap that passed its simulation. */
async function sendSwap(
  walletId: string,
  from: string,
  prepared: Prepared,
  pin: string,
  initiator: Initiator,
  onStep: (s: string) => void,
  reviewedDigest: string,
  onSubmitted?: (pending: TxOutcome) => void,
): Promise<TxOutcome> {
  if (!prepared.simulated) throw new Error(`The swap failed its simulation, so it wasn't sent${prepared.simulationError ? `: ${prepared.simulationError}` : "."}`);
  onStep("Signing the swap…");
  if (prepared.execution === "atomic") {
    if (prepared.expiresAt < Date.now() + 3_000) throw new ExpiredError();
    await checkStorage();
    const { minimumAmountOutRaw, tokenIn, tokenOut, amountIn } = prepared.quote;
    if (!minimumAmountOutRaw) throw new Error("The atomic swap is missing its minimum output. Prepare it again.");
    const signed = await signWithPin<BatchSigned>("batch.sign", { id: prepared.id, wallet: walletId, digest: reviewedDigest }, pin);
    const details: TxDetails = { kind: "swap", atomicSwap: true, amount: amountIn, token: tokenIn.symbol, recipient: signed.from, initiator };
    await track(signed.chainId, signed.hash, signed.from, String(signed.nonce), details);
    const pending: TxOutcome = { hash: signed.hash, chainId: signed.chainId, explorerUrl: explorerTx(signed.hash), state: "pending",
      atomicSwap: { from: signed.from, tokenOut: tokenOut.symbol, minimumAmountOutRaw, details } };
    onSubmitted?.(pending);
    const sent = await call<SendBroadcast>("batch.broadcast", { id: prepared.id });
    if (sent.status === "rejected") {
      await native("update_tracked_transaction", { chainId: signed.chainId, txHash: signed.hash, status: "dropped", blockNumber: null, blockHash: null, receiptStatus: null }).catch(() => {});
      return { ...pending, state: "rejected", detail: sent.error ?? sent.detail };
    }
    return { ...pending, explorerUrl: sent.explorerUrl ?? pending.explorerUrl, state: sent.status === "unknown" ? "unclear" : "pending", detail: sent.detail };
  }
  const { signed, sent } = await signTrackBroadcast(
    walletId,
    from,
    prepared,
    "swap",
    pin,
    initiator,
    reviewedDigest,
    (s) => onSubmitted?.({ hash: s.hash, chainId: s.chainId, explorerUrl: explorerTx(s.hash), state: "pending" }),
  );
  const state: TxOutcome["state"] = sent.status === "success" ? "confirmed" : sent.status === "reverted" ? "reverted" : sent.status === "pending" ? "pending" : "unclear";
  return { hash: signed.hash, chainId: signed.chainId, explorerUrl: sent.explorerUrl ?? explorerTx(signed.hash), state, detail: sent.error };
}
