// @pipeline sign
/**
 * Desktop UI bridge for gift links (research/scopes/25-gift-links.md).
 *
 * Keys, links and 5-word codes never pass through JavaScript: Rust writes shared links straight
 * to the clipboard (arboard), shows codes in a native dialog, parses opened links into opaque
 * claim ids, and signs sweeps / funding sends only on explicit PIN approval.
 */
import { isTauri } from "@tauri-apps/api/core";
import { approveSend, prepareSend, type TxOutcome } from "@/features/actions";
import { native, reviewSend, type GiftRecovered, type ClaimDone, type ClaimOpened, type ClaimView, type ClaimedGiftView, type GiftShared, type GiftView, type ReviewExpectation, type SendPreview, type SigningReview } from "@/lib/backend";
import { walletApi } from "@/features/wallet";

export const hasGiftBackend = () => isTauri();

export const explorerTxUrl = (hash: string) => `https://sepolia.etherscan.io/tx/${hash}`;

export function giftPrivacyCopy(protect: boolean) {
  return {
    warning: protect
      ? "Anyone with this link and the 5-word code can claim the gift. Send the link and the code separately."
      : "Anyone with this link can claim the gift. Send it only to the person it's for.",
    publicInfo: "Public on chain: your address funds the gift account, and whoever claims it sweeps into theirs.",
    privateInfo: "Never leaves PAWS or enters chat: the link, the key, and the code.",
  };
}

export const isGiftStaleUnclaimed = (gift: Pick<GiftView, "status" | "expiresAt">, nowMs = Date.now()): boolean => {
  return gift.status === "funded" && gift.expiresAt !== null && nowMs >= gift.expiresAt;
};

export type GiftLifecycleStatus =
  | "created"
  | "funding_pending"
  | "funded"
  | "funding_failed"
  | "broadcast_unknown"
  | "claim_pending"
  | "claim_confirmed"
  | "claim_failed"
  | "claim_unknown"
  | "take_back_pending"
  | "take_back_confirmed"
  | "take_back_failed"
  | "take_back_unknown"
  | "claimed"
  | "taken_back"
  | "unknown";

export type GiftStatusTone = "confirmed" | "pending" | "failed" | "unknown" | "neutral";

export interface GiftStatusMeta {
  label: string;
  tone: GiftStatusTone;
  detail?: string;
}

export interface GiftRecoveryInfo {
  state: "idle" | "running" | "pending" | "completed" | "failed";
  processed?: number | null;
  total?: number | null;
  error?: string | null;
}

export function describeGiftStatus(status: string | null | undefined): GiftStatusMeta {
  switch (status) {
    case "created":
      return { label: "Created", tone: "neutral", detail: "Gift prepared; funding not yet broadcast." };
    case "funding_pending":
      return { label: "Funding pending", tone: "pending", detail: "Funding transaction is waiting for confirmation on chain." };
    case "funded":
      return { label: "Funded", tone: "confirmed", detail: "Ready to share or claim." };
    case "funding_failed":
      return { label: "Funding failed", tone: "failed", detail: "The funding transaction failed. Nothing was funded." };
    case "broadcast_unknown":
      return { label: "Broadcast unknown", tone: "unknown", detail: "Broadcast outcome is uncertain; checking chain status before retrying." };
    case "claim_pending":
      return { label: "Claim pending", tone: "pending", detail: "Claim transaction is waiting for confirmation on chain." };
    case "claim_confirmed":
      return { label: "Claim confirmed", tone: "confirmed", detail: "Claim confirmed on chain." };
    case "claim_failed":
      return { label: "Claim failed", tone: "failed", detail: "The claim transaction failed on chain." };
    case "claim_unknown":
      return { label: "Claim unknown", tone: "unknown", detail: "Claim outcome is uncertain; an earlier attempt may still succeed." };
    case "take_back_pending":
      return { label: "Take-back pending", tone: "pending", detail: "Take-back transaction is waiting for confirmation on chain." };
    case "take_back_confirmed":
      return { label: "Take-back confirmed", tone: "confirmed", detail: "Funds were returned to your wallet." };
    case "take_back_failed":
      return { label: "Take-back failed", tone: "failed", detail: "Take-back failed. The recipient's claim may have won the race." };
    case "take_back_unknown":
      return { label: "Take-back unknown", tone: "unknown", detail: "Take-back outcome is uncertain; an earlier attempt may still succeed." };
    case "claimed":
      return { label: "Claimed", tone: "confirmed" };
    case "taken_back":
      return { label: "Taken back", tone: "neutral" };
    case "unknown":
    default:
      return {
        label: "Unknown",
        tone: "unknown",
        detail: "Swept on chain. Claim or take-back cannot be determined without local history.",
      };
  }
}

export function isTakeBackAllowed(gift: GiftView & { retryAllowed?: boolean | null }): boolean {
  if (gift.status === "funded") return true;
  if (gift.status === "take_back_failed") return gift.retryAllowed === true;
  return false;
}

export function isTakeBackInFlight(status: string | null | undefined): boolean {
  return status === "take_back_pending" || status === "take_back_unknown";
}

export function isClaimInFlight(status: string | null | undefined): boolean {
  return status === "claim_pending" || status === "claim_unknown";
}

export function deduplicateGifts<T extends { index: number; address: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = `${item.index}:${item.address.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function formatGiftDate(createdAt: number | null): string {
  if (createdAt === null || !Number.isFinite(createdAt)) return "Recent";
  return new Date(createdAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export const nextGiftAddress = (walletId: string) => native<string>("gift_next_address", { wallet: walletId });

/**
 * True when the wallet core asks for the gift check first (`gift.recheck`): restore recovery hasn't run for this wallet,
 * or its next gift account turned out to be used. The PIN then runs `recoverGifts` (public chain reads only; nothing
 * is sent), and the gift is prepared again.
 */
export const needsGiftRecheck = (e: unknown): boolean => /^gift\.recheck/.test(walletApi.errorMessage(e));

/** Runs the gift check with the PIN (goal 261202-gift-reliability). */
export const recoverGifts = (walletId: string, pin: string) => native<GiftRecovered>("gift_recover", { wallet: walletId, pin });

/** What each gift status means, in words. */
const GIFT_STATUS_LABEL: Record<string, string> = {
  reserved: "Not funded",
  funding_pending: "Funding…",
  funded: "Funded",
  funding_failed: "Funding failed",
  broadcast_unknown: "Not confirmed yet",
  claimed: "Claimed",
  taken_back: "Taken back",
  unknown: "Swept (after restore)",
};
export const giftStatusLabel = (status: string): string => GIFT_STATUS_LABEL[status] ?? status;
/** A gift that can still be shared again or taken back (its funds may still be on the gift account). */
export const giftIsOpen = (status: string): boolean => status === "funded" || status === "broadcast_unknown" || status === "funding_pending";
/** A gift's amount for display; unknown amounts (rebuilt by restore recovery, or never funded) are said, never guessed. */
export const giftAmountLabel = (amountWei: string | null, format: (wei: string) => string): string => (amountWei === null ? "Amount unknown" : `${format(amountWei)} ETH`);

export function giftExpectation(giftAddress: string, amount: string): ReviewExpectation {
  return {
    recipient: { value: giftAddress, source: "New one-time gift account" },
    amount: { value: amount.trim(), source: "Gift screen" },
    token: { value: "ETH", source: "Gift screen" },
  };
}

export async function prepareGiftFunding(
  walletId: string,
  from: string,
  amount: string,
): Promise<{ giftAddress: string; preview: SendPreview; review: SigningReview }> {
  const cleanAmount = amount.trim();
  const giftAddress = await nextGiftAddress(walletId);
  const preview = await prepareSend(walletId, from, giftAddress, cleanAmount);
  const review = await reviewSend(walletId, preview.id, giftExpectation(giftAddress, cleanAmount));
  return { giftAddress, preview, review };
}

export const shareGift = (digest: string) => native<GiftShared>("gift_share", { digest });

export interface FundGiftResult {
  outcome: TxOutcome;
  shared?: GiftShared;
  shareError?: string;
}

/** Signs and broadcasts a gift funding send in one PIN approval, then asks Rust to copy its link. */
export async function fundAndShareGift(
  walletId: string,
  preview: Pick<SendPreview, "id" | "to" | "amount" | "expiresAt">,
  pin: string,
  onStep: (step: string) => void,
  reviewedDigest: string,
  protect: boolean,
): Promise<FundGiftResult> {
  const outcome = await approveSend(walletId, preview, pin, onStep, "you", reviewedDigest, undefined, { protect });
  if (outcome.state === "rejected" || !outcome.giftDigest) return { outcome };
  onStep(protect ? "Copying link and showing 5-word code…" : "Copying gift link…");
  try {
    const shared = await shareGift(outcome.giftDigest);
    return { outcome, shared };
  } catch (e) {
    return { outcome, shareError: walletApi.errorMessage(e) };
  }
}

export const listGifts = (walletId: string) => native<GiftView[]>("gifts_list", { wallet: walletId });
export const listClaimedGifts = (walletId: string) => native<ClaimedGiftView[]>("claimed_gifts_list", { wallet: walletId });

export async function shareGiftAgain(walletId: string, index: number, pin: string): Promise<GiftShared> {
  try {
    return await native<GiftShared>("gift_share_again", { wallet: walletId, index, pin });
  } catch (e) {
    const msg = walletApi.errorMessage(e);
    throw new Error(/wrong pin/i.test(msg) ? "That PIN didn't work. Try again." : msg);
  }
}

export async function takeBackGift(walletId: string, index: number, pin: string): Promise<ClaimDone> {
  try {
    return await native<ClaimDone>("gift_take_back", { wallet: walletId, index, pin });
  } catch (e) {
    const msg = walletApi.errorMessage(e);
    throw new Error(/wrong pin/i.test(msg) ? "That PIN didn't work. Try again." : msg);
  }
}

export const claimGiftFromClipboard = () => native<ClaimOpened>("gift_claim_from_clipboard");
export const openGiftLink = (link: string) => native<ClaimOpened>("gift_claim_link", { link: link.trim() });
export const listOpenClaims = () => native<ClaimOpened[]>("gift_open_claims");
export const unlockGiftClaim = (claimId: string, code: string) => native<void>("gift_unlock_claim", { claimId, code: code.trim() });
export const getClaimView = (claimId: string, walletId?: string | null) =>
  native<ClaimView>("gift_claim_view", { claimId, wallet: walletId ?? null });

export async function claimGift(claimId: string, walletId: string, to: string, pin: string): Promise<ClaimDone> {
  try {
    return await native<ClaimDone>("gift_claim", { claimId, wallet: walletId, to, pin });
  } catch (e) {
    const msg = walletApi.errorMessage(e);
    throw new Error(/wrong pin/i.test(msg) ? "That PIN didn't work. Try again." : msg);
  }
}
