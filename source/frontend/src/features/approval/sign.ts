/**
 * Signing a draft Mittens prepared, once you've entered your PIN on its review card.
 *
 *   send  the exact prepared send is signed (features/actions approveSend). It comes back
 *         `pending`, with the transaction to follow (follow.ts) until the network confirms it.
 *   swap  the exact prepared swap is signed. `onSubmitted` reports it as soon as it is sent, with
 *         the transaction to follow (live status every 4 s), and the result comes once the network
 *         answers. If the token needs an approval first, that goes out
 *         and the swap comes back re-prepared, unsigned, with a new card to check (`ready`).
 *
 * A draft that ran out before you signed becomes `expired`: nothing is signed, and Mittens has
 * to prepare it again. A wrong PIN or locked local data is thrown, so the PIN dialog shows it.
 */
import { approveBatchPayments, approveSend, approveSwapDraft, ExpiredError, formatWeiToEth, type AppTxContext, type TxOutcome } from "@/features/actions";
import { reviewBatch, reviewSend, reviewSwapStep, type BatchPreview, type Prepared, type SendPreview, type SigningReview } from "@/lib/backend";
import type { ReviewCardData, ReviewStatus } from "./components/ReviewCard";

/** The part of the agent's draft that signing needs (`AgentDraft` in backend/src/pipeline/orchestrator/draft.ts). */
export type SignableDraft =
  | { kind: "send"; preview: Pick<SendPreview, "id" | "from" | "to" | "amount" | "expiresAt"> }
  | { kind: "swap"; preview: Prepared }
  | { kind: "batch"; preview: Pick<BatchPreview, "id" | "from" | "expiresAt" | "payments" | "totals"> };

export type DraftReviewResult = { kind: "review"; review: SigningReview } | { kind: "expired" };

/**
 * Rust's clear-signing review of the draft's exact bytes, shown in the PIN dialog. The PIN then signs
 * only the reviewed bytes (its digest). A blocked review is returned too, so the dialog can say why.
 *
 * A send passes what its card shows (SG-06): the recipient (an ENS name by its name, so Rust looks it
 * up itself; else the address) and the amount. Rust blocks the review unless the bytes pay exactly that.
 */
export async function reviewDraft(wallet: string, draft: SignableDraft, card: Pick<ReviewCardData, "recipient" | "amount"> | null = null): Promise<DraftReviewResult> {
  if (draft.preview.expiresAt < Date.now() + 3_000) return { kind: "expired" };
  const recipient = card?.recipient ?? null;
  const expected = recipient
    ? {
        recipient: { value: recipient.label === "ENS name" && recipient.name ? recipient.name : recipient.address, source: "From chat" },
        ...(card?.amount ? { amount: { value: card.amount, source: "From chat" } } : {}),
      }
    : null;
  const review =
    draft.kind === "send"
      ? await reviewSend(wallet, draft.preview.id, expected)
      : draft.kind === "batch" || draft.preview.execution === "atomic"
        ? await reviewBatch(wallet, draft.preview.id, null)
        : await reviewSwapStep(wallet, draft.preview.id, draft.preview.needsApproval ? "approve" : "swap");
  return { kind: "review", review };
}

export type SignResult =
  /** `outcome`: set when the transaction is still pending and should be followed (follow.ts). */
  | {
      status: Exclude<ReviewStatus, "ready">;
      note?: string;
      outcome?: TxOutcome;
      /** With `unclear`: the transaction is gone; its nonce went to another transaction, or to one PAWS couldn't identify. */
      replaced?: "other" | "unidentified";
    }
  /** A swap after its token approval: a new card to approve. */
  | { status: "ready"; note: string; draft: SignableDraft; review: ReviewCardData };

/** `document`: the draft pays an attached invoice; send.sign carries it for Rust's payee check. */
export async function signDraft(
  wallet: string,
  draft: SignableDraft,
  pin: string,
  onStep: (s: string) => void,
  onSubmitted: (pending: SignResult) => void,
  /** The digest of the review shown in the PIN dialog: only those bytes are signed. */
  reviewedDigest: string,
  /** The draft pays an attached invoice: send.sign carries it for Rust's payee check (§2.2.10). */
  document?: { sessionId: string; docKey: string },
  /** A spending bucket to file a send or batch under (never reaches prepare, review or sign). */
  app: AppTxContext = {},
): Promise<SignResult> {
  // Without a bucket the calls are exactly what they were.
  const bucketed = app.bucketId !== undefined;
  try {
    if (draft.kind === "send") {
      // Only a document payment passes `document`; every other send calls approveSend exactly as before.
      const out = bucketed
        ? await approveSend(wallet, draft.preview, pin, onStep, "mittens", reviewedDigest, document, undefined, app)
        : document
          ? await approveSend(wallet, draft.preview, pin, onStep, "mittens", reviewedDigest, document)
          : await approveSend(wallet, draft.preview, pin, onStep, "mittens", reviewedDigest);
      return toFollow(out);
    }
    if (draft.kind === "batch") {
      // Batch amounts are wei strings; history records ETH, exactly (bigint sum, all 18 decimals).
      const totalWei = draft.preview.totals.ETH ?? draft.preview.payments.reduce((sum, p) => sum + BigInt(p.amount), 0n).toString();
      const amountTotal = formatWeiToEth(totalWei, 18);
      const out = await approveBatchPayments(
        wallet,
        draft.preview,
        { amountTotal, token: "ETH", recipientLabel: `${draft.preview.payments.length} recipients` },
        pin,
        onStep,
        "mittens",
        reviewedDigest,
        ...(bucketed ? [app] : []),
      );
      return toFollow(out);
    }
    const r = await approveSwapDraft(wallet, draft.preview, pin, onStep, reviewedDigest, (out) => onSubmitted(toFollow(out)));
    if (r.kind === "sent") return toFollow(r.outcome);
    return {
      status: "ready",
      note: "The token approval went through. Check the swap and sign.",
      draft: { kind: "swap", preview: r.prepared },
      review: swapReview(r.prepared),
    };
  } catch (e) {
    if (e instanceof ExpiredError) return { status: "expired" };
    throw e;
  }
}

type OutcomeResult = Extract<SignResult, { status: Exclude<ReviewStatus, "ready"> }>;

/** The result right after signing: a transaction still pending carries itself, to be followed. */
const toFollow = (o: TxOutcome): OutcomeResult => ({ ...fromOutcome(o), ...(o.state === "pending" || (o.atomicSwap && o.state === "unclear") ? { outcome: o } : {}) });

/** What a sent transaction's state means on the card. */
export function fromOutcome(o: TxOutcome): OutcomeResult {
  const why = o.detail ? `: ${o.detail}` : "";
  switch (o.state) {
    case "confirmed":
      return { status: "confirmed", note: "Confirmed on the network." };
    case "pending":
      return { status: "pending", note: "Sent. Waiting for the network to confirm it…" };
    case "unclear":
      return { status: "unclear", note: "Sent, but the network hasn't confirmed it yet. Check Transaction history before trying again." };
    case "rejected":
      return { status: "failed", note: `The network rejected it${why}.` };
    case "reverted":
      return { status: "failed", note: `It failed on chain${why}. The network fee was still paid.` };
  }
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The card for a re-prepared swap, built the same way as the agent's. */
function swapReview(p: Prepared): ReviewCardData {
  const q = p.quote;
  return {
    action: "swap",
    button: "Sign and swap",
    recipient: null,
    amount: q.amountIn,
    token: q.tokenIn.symbol,
    tokenOut: q.tokenOut.symbol,
    expectedOut: `${q.amountOut} ${q.tokenOut.symbol}`,
    fiatValue: Number.isFinite(p.valueUsd) ? usd(p.valueUsd) : null,
    estimatedFee: null,
    maxTotal: null,
    warnings: [],
  };
}
