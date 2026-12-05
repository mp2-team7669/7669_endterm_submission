// @pipeline payment-links
/**
 * Payment requests on the pay screen. Rust owns the format and every check (payment_request.rs):
 * this file only calls it, hands over links the OS delivered, and parses the amount the payer types
 * (exact bigint wei, never a float). Nothing here prepares, signs or sends.
 */
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { native } from "@/lib/backend";

/** Rust's `VerifiedPaymentRequest`: checked values only. */
export interface VerifiedPaymentRequest {
  link: string;
  requestId: string;
  chainId: number;
  network: string;
  asset: string;
  recipient: string;
  amountWei: string;
  amount: string;
  createdAt: number;
}

export const verifyPaymentRequest = (code: string) => native<VerifiedPaymentRequest>("payment_request_verify", { code });

export type ReplayState =
  | "seen"
  | "verified"
  | "payment_prepared"
  | "submitted"
  | "confirmed"
  | "expired"
  | "failed"
  | "dismissed";

export interface ReplayRecord {
  requester: string;
  requestId: string;
  state: ReplayState;
  txHash: string | null;
  updatedAt: number;
}

export interface OpenedPaymentRequest {
  version: number;
  encrypted: boolean;
  requestId: string;
  chainId: number;
  network: string;
  asset: string;
  requester: string;
  requesterContact: string | null;
  receiving: string;
  amount: string;
  amountWei: string;
  createdAt: number;
  expiresAt: number | null;
  payer: string | null;
  warnings: string[];
  replayBefore: ReplayRecord | null;
}

export interface CreatedPaymentRequest {
  link: string;
  code: string;
  requestId: string;
  requester: string;
  receiving: string;
  amount: string;
  amountWei: string;
  createdAt: number;
  expiresAt: number;
}

export type RequestStatusKind = "open" | "confirming" | "partial" | "paid" | "expired" | "cancelled";

export interface RequestPaymentItem {
  txHash: string;
  from: string;
  amountWei: string;
  block: number;
  confirmed: boolean;
}

export interface PaymentRequestStatus {
  requestId: string;
  status: RequestStatusKind;
  amountWei: string;
  receivedWei: string;
  overpaid: boolean;
  receiving: string;
  createdAt: number;
  expiresAt: number;
  payments: RequestPaymentItem[];
}

export interface QueuedLink {
  id: number;
  link: string;
  receivedAt: number;
}

export const isV2PayLink = (link: string): boolean => /^paws:\/\/pay\/v2\//i.test(link.trim());

export const openPaymentRequest = (link: string, code?: string | null) =>
  native<OpenedPaymentRequest>("payment_request_open", { link, code: code?.trim() || null });

export const createPaymentRequest = (args: {
  wallet: string;
  address: string;
  amount: string;
  validitySecs?: number;
  payer?: string;
  pin: string;
}) =>
  native<CreatedPaymentRequest>("payment_request_create", {
    wallet: args.wallet,
    address: args.address,
    amount: args.amount,
    validitySecs: args.validitySecs ?? null,
    payer: args.payer?.trim() || null,
    pin: args.pin,
  });

export const listPaymentRequests = () => native<PaymentRequestStatus[]>("payment_requests_list", {});

export const getPaymentRequestStatus = (requestId: string) =>
  native<PaymentRequestStatus>("payment_request_status", { requestId });

export const cancelPaymentRequest = (requestId: string) =>
  native<boolean>("payment_request_cancel", { requestId });

export const listPendingPaymentLinks = () => native<QueuedLink[]>("payment_links_pending", {});

export const settlePaymentLink = (id: number, dismissed: boolean) =>
  native<boolean>("payment_link_settle", { id, dismissed });

export const advancePaymentReplay = (
  requester: string,
  requestId: string,
  state: ReplayState,
  txHash?: string | null,
) =>
  native<ReplayRecord | null>("payment_replay_advance", {
    requester,
    requestId,
    state,
    txHash: txHash ?? null,
  });

/** The link the OS delivered, once (then null). */
export const takeIncomingPaymentLink = () => native<string | null>("payment_request_take_incoming");

/**
 * Opens the pay screen for each link the OS delivers: one waiting from a cold start, then each new
 * one. The screen checks it; opening it never prepares or signs anything.
 */
export function startPaymentLinks(open: (code: string) => void): void {
  const take = () =>
    takeIncomingPaymentLink()
      .then((code) => code && open(code))
      .catch(() => {}); // outside the desktop app there is nothing to take
  void listen("payment-request:incoming", take).catch(() => {});
  take();
}

export const PAY_STATUS = {
  ready: "Ready for review",
  pin: "Awaiting PIN authorization",
  sent: "Sent",
  confirmed: "Confirmed on chain (3 confirmations) for this transaction",
  failed: "Failed",
  cancelled: "Cancelled, nothing was sent",
} as const;

const WEI_PER_GWEI = 1_000_000_000n;
const WEI_PER_ETH = 1_000_000_000_000_000_000n;

/** The amount the payer chose: decimal ETH with at most 9 decimals, above 0, as exact wei. */
export function parseChosenAmount(input: string): { ok: true; wei: bigint; text: string } | { ok: false; error: string } {
  const t = input.trim();
  const m = /^(0|[1-9]\d{0,8})(?:\.(\d+))?$/.exec(t);
  if (!m) return { ok: false, error: "Enter an amount in ETH, like 0.001." };
  const frac = m[2] ?? "";
  if (frac.length > 9) return { ok: false, error: "Use at most 9 decimals." };
  const wei = BigInt(m[1]!) * WEI_PER_ETH + BigInt(frac.padEnd(9, "0")) * WEI_PER_GWEI;
  if (wei === 0n) return { ok: false, error: "The amount must be more than 0." };
  return { ok: true, wei, text: formatWei(wei) };
}

/** Exact decimal ETH from wei, trailing zeros dropped. */
export function formatWei(wei: bigint): string {
  const whole = wei / WEI_PER_ETH;
  const frac = (wei % WEI_PER_ETH).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export interface SavedCreatedPaymentLink extends CreatedPaymentRequest {
  walletId?: string;
}

const CREATED_LINKS_KEY = "paws:created_payment_links";

function loadSavedCreatedLinks(): SavedCreatedPaymentLink[] {
  try {
    const raw = typeof sessionStorage !== "undefined" ? sessionStorage.getItem(CREATED_LINKS_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedCreatedPaymentLink[]) : [];
  } catch {
    return [];
  }
}

export const isForAccount = (
  item: Pick<SavedCreatedPaymentLink, "requester" | "walletId">,
  address: string,
  walletId?: string,
): boolean =>
  item.requester.toLowerCase() === address.toLowerCase() &&
  (!walletId || !item.walletId || item.walletId === walletId);

export const useCreatedPaymentLinksStore = create<{
  items: SavedCreatedPaymentLink[];
  add: (item: CreatedPaymentRequest, walletId?: string) => void;
}>((set) => ({
  items: loadSavedCreatedLinks(),
  add: (item, walletId) =>
    set((s) => {
      const entry: SavedCreatedPaymentLink = walletId ? { ...item, walletId } : item;
      const next = [entry, ...s.items.filter((x) => x.requestId !== item.requestId)].slice(0, 20);
      try {
        if (typeof sessionStorage !== "undefined") sessionStorage.setItem(CREATED_LINKS_KEY, JSON.stringify(next));
      } catch {}
      return { items: next };
    }),
}));
