// @pipeline payment-links
/**
 * The pay screen's steps, apart from React so tests drive them: open (Rust checks the request),
 * review (prepare + Rust's clear-signing review of exactly the signed recipient and the chosen
 * amount), pay (approveSend with the reviewed digest). Each step only runs when the user asks.
 */
import type { ReviewExpectation, SendPreview, SigningReview } from "@/lib/backend";
import type { TxOutcome } from "./api";
import {
  isV2PayLink,
  parseChosenAmount,
  type OpenedPaymentRequest,
  type ReplayRecord,
  type ReplayState,
  type VerifiedPaymentRequest,
} from "./paymentRequest";

export const SIGNED_BY_RECIPIENT = "Payment request (signed by the recipient)";

export interface PayDeps {
  verify?: (code: string) => Promise<VerifiedPaymentRequest>;
  open?: (link: string, code?: string | null) => Promise<OpenedPaymentRequest>;
  advanceReplay?: (requester: string, requestId: string, state: ReplayState, txHash?: string | null) => Promise<ReplayRecord | null>;
  prepare: (walletId: string, from: string, to: string, amount: string) => Promise<SendPreview>;
  review: (walletId: string, id: string, expected: ReviewExpectation) => Promise<SigningReview>;
  approve: (walletId: string, preview: SendPreview, pin: string, onStep: (s: string) => void, initiator: "you", digest: string) => Promise<TxOutcome>;
}

export function fromVerifiedV1(v: VerifiedPaymentRequest): OpenedPaymentRequest {
  return {
    version: 1,
    encrypted: false,
    requestId: v.requestId,
    chainId: v.chainId,
    network: v.network,
    asset: v.asset,
    requester: v.recipient,
    requesterContact: null,
    receiving: v.recipient,
    amount: v.amount,
    amountWei: v.amountWei,
    createdAt: v.createdAt,
    expiresAt: null,
    payer: null,
    warnings: ["v1_unencrypted"],
    replayBefore: null,
  };
}

/** Rust checks the request; the result is frozen so nothing on the screen can change it. */
export async function openRequest(
  deps: Pick<PayDeps, "verify" | "open">,
  link: string,
  code?: string | null,
): Promise<Readonly<OpenedPaymentRequest>> {
  if (deps.open && (isV2PayLink(link) || !deps.verify)) {
    return Object.freeze(await deps.open(link, code));
  }
  if (deps.verify) {
    return Object.freeze(fromVerifiedV1(await deps.verify(link)));
  }
  throw new Error("Payment verification is not available.");
}

type AnyRequest = OpenedPaymentRequest | VerifiedPaymentRequest;
const receivingOf = (r: AnyRequest) => ("receiving" in r ? r.receiving : r.recipient);
const requesterOf = (r: AnyRequest) => ("requester" in r ? r.requester : r.recipient);

/** What the clear-signing review must find in the bytes: the receiving address and the chosen amount. */
export function paymentExpectation(request: AnyRequest, chosenAmount: string): ReviewExpectation {
  return {
    recipient: { value: receivingOf(request), source: SIGNED_BY_RECIPIENT },
    amount: { value: chosenAmount, source: "Pay screen (the amount you chose)" },
    token: { value: "ETH", source: SIGNED_BY_RECIPIENT },
  };
}

export const isOwnRequest = (request: AnyRequest, ownAddresses: Iterable<string>): boolean => {
  const req = requesterOf(request).toLowerCase();
  const recv = receivingOf(request).toLowerCase();
  return [...ownAddresses].some((a) => {
    const l = a.toLowerCase();
    return l === req || l === recv;
  });
};

/** Prepare (nothing signed) and Rust's review. Refuses your own request, a bad amount, or a preparation that differs. */
export async function reviewPayment(
  deps: Pick<PayDeps, "prepare" | "review" | "advanceReplay">,
  args: { walletId: string; from: string; request: AnyRequest; amountText: string; ownAddresses: Iterable<string> },
): Promise<{ preview: SendPreview; review: SigningReview; amount: string }> {
  if (isOwnRequest(args.request, args.ownAddresses)) throw new Error("This is your own payment request, so it can't be paid from this wallet.");
  const chosen = parseChosenAmount(args.amountText);
  if (!chosen.ok) throw new Error(chosen.error);
  const target = receivingOf(args.request);
  const preview = await deps.prepare(args.walletId, args.from, target, chosen.text);
  if (preview.to.toLowerCase() !== target.toLowerCase() || preview.amountWei !== chosen.wei.toString()) {
    throw new Error("The prepared payment didn't match this request, so nothing was signed.");
  }
  const review = await deps.review(args.walletId, preview.id, paymentExpectation(args.request, chosen.text));
  await deps.advanceReplay?.(requesterOf(args.request), args.request.requestId, "payment_prepared").catch(() => {});
  return { preview, review, amount: chosen.text };
}

/** The PIN signs only the reviewed digest, through the existing send path. */
export async function payReviewed(
  deps: Pick<PayDeps, "approve" | "advanceReplay">,
  args: { walletId: string; request?: AnyRequest; preview: SendPreview; review: SigningReview; pin: string; onStep: (s: string) => void },
): Promise<TxOutcome> {
  if (!args.review.signable) throw new Error(args.review.blockReasons[0] ?? "This payment was blocked by the wallet's review.");
  const out = await deps.approve(args.walletId, args.preview, args.pin, args.onStep, "you", args.review.digest);
  if (args.request) {
    const state: ReplayState =
      out.state === "confirmed" ? "confirmed" : out.state === "reverted" || out.state === "rejected" ? "failed" : "submitted";
    await deps.advanceReplay?.(requesterOf(args.request), args.request.requestId, state, out.hash).catch(() => {});
  }
  return out;
}
