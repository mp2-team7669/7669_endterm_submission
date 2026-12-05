// @pipeline ui
// What the Privacy Pools approval dialog shows, built only from Rust's review of the exact
// transaction, plus a plain line on what becomes public. Pure, so each card is tested.
import type { ApprovalSummary } from "@/features/actions";
import type { TxDetails } from "@/features/history";
import { formatUnits } from "@paws/core/chain";
import {
  ethFromWei,
  type PoolDepositReview,
  type PoolDirectWithdrawReview,
  type PoolFundingReview,
  type PoolNote,
  type PoolRagequitReview,
  type PoolRegistrationReview,
  type PoolTxKind,
} from "./poolApi";

export function short(hex: string): string {
  return hex.length > 14 ? `${hex.slice(0, 6)}…${hex.slice(-4)}` : hex;
}

const eth = (wei: string) => `${ethFromWei(wei)} ETH`;

export const KIND_LABEL: Record<PoolTxKind, string> = {
  registration: "Registration",
  deposit: "Deposit",
  withdrawal: "Withdrawal",
  ragequit: "Public exit",
  funding: "Pool account funding",
};

export function registrationSummary(r: PoolRegistrationReview): ApprovalSummary {
  const step = r.step === "authPolicy" ? "Step 1 of 2 · authorise the pool account" : "Step 2 of 2 · publish the viewing key";
  return {
    amount: "Register pool account",
    caption: step,
    rows: [
      { label: "Pool account", value: short(r.owner) },
      { label: "Contract", value: `0xbow Keystore ${short(r.target)}` },
      { label: "Value", value: "0 ETH" },
      { label: "Max network fee", value: eth(r.maxFeeWei) },
      { label: "Nonce", value: String(r.nonce) },
    ],
    notes: ["Public: this account uses Privacy Pools. The pool account pays the gas."],
  };
}

export function fundingSummary(r: PoolFundingReview): ApprovalSummary {
  return {
    amount: eth(r.valueWei),
    caption: `From stealth ${short(r.fromStealth)} to your pool account`,
    rows: [
      { label: "Pool account", value: short(r.owner) },
      { label: "Covers", value: "Registration gas" },
      { label: "Max network fee", value: eth(r.maxFeeWei) },
      { label: "Nonce", value: String(r.nonce) },
    ],
    notes: ["Public: this stealth address sent ETH to the pool account. Not public: your main account."],
  };
}

export function depositSummary(r: PoolDepositReview): ApprovalSummary {
  return {
    amount: eth(r.principalWei),
    caption: `From stealth ${short(r.fromStealth)} into the pool`,
    rows: [
      { label: "Note owner", value: `Pool account ${short(r.owner)}` },
      { label: "Vetting fee", value: eth(r.vettingFeeWei) },
      { label: "Total sent", value: eth(r.valueWei) },
      { label: "Max network fee", value: eth(r.maxFeeWei) },
      { label: "Contract", value: `Entrypoint ${short(r.target)}` },
      { label: "Commitment", value: short(r.commitment) },
    ],
    notes: ["Public: the stealth address, the amount and the time. Not public: who owns the note."],
  };
}

export function withdrawSummary(r: PoolDirectWithdrawReview): ApprovalSummary {
  return {
    amount: eth(r.netPayoutWei),
    caption: `To your main account ${short(r.recipientMain)}`,
    rows: [
      { label: "From note", value: `${eth(r.inputNoteWei)} · ${short(r.commitment)}` },
      { label: "Change kept in pool", value: eth(r.expectedChangeWei) },
      { label: "Relayer fee", value: "None (sent by your main account)" },
      { label: "Max network fee", value: eth(r.maxNetworkFeeWei) },
      { label: "Contract", value: `Vault ${short(r.target)}` },
    ],
    notes: ["Public: your main account received this amount from the pool. Not public: which deposit it came from."],
  };
}

export function ragequitSummary(r: PoolRagequitReview): ApprovalSummary {
  return {
    amount: eth(r.principalWei),
    caption: `Public exit to pool account ${short(r.owner)}`,
    rows: [
      { label: "Note", value: short(r.commitment) },
      { label: "Max network fee", value: eth(r.maxFeeWei) },
      { label: "Contract", value: `Vault ${short(r.target)}` },
    ],
    notes: ["Public: which deposit was yours. Use this when the ASP won't approve the note."],
  };
}

export type NoteTone = "ready" | "waiting" | "done" | "problem";

/** A note's state in one phrase, with what the user can do next. */
export function noteState(n: PoolNote): { label: string; tone: NoteTone; detail?: string; withdraw: boolean; exit: boolean } {
  if (n.state === "confirming") return { label: "Confirming on Sepolia", tone: "waiting", withdraw: false, exit: false };
  if (n.state === "unverified") return { label: "Can't verify right now", tone: "problem", detail: n.detail, withdraw: false, exit: false };
  if (n.spent) return { label: "Spent", tone: "done", withdraw: false, exit: false };
  if (n.aspStatus === "approved") return { label: "Ready to withdraw", tone: "ready", withdraw: true, exit: true };
  if (n.aspStatus === "notIncluded") {
    return { label: "Waiting for ASP approval", tone: "waiting", detail: "The ASP usually approves a deposit within a few hours.", withdraw: false, exit: true };
  }
  return { label: "ASP unavailable", tone: "problem", detail: n.aspDetail ?? undefined, withdraw: false, exit: true };
}

const ethExact = (wei: string) => formatUnits(BigInt(wei), 18);

/**
 * The history row for a pool transaction, saved under its hash before it is sent. A withdrawal or a
 * public exit is money coming back from the pool ("receive", from the contract); the rest are sends.
 */
export const poolDetails = {
  funding: (r: PoolFundingReview): TxDetails => ({ kind: "send", amount: ethExact(r.valueWei), token: "ETH", recipient: r.owner, initiator: "you" }),
  registration: (r: PoolRegistrationReview): TxDetails => ({ kind: "send", amount: "0", token: "ETH", recipient: r.target, initiator: "you" }),
  deposit: (r: PoolDepositReview): TxDetails => ({ kind: "send", amount: ethExact(r.valueWei), token: "ETH", recipient: r.target, initiator: "you" }),
  withdrawal: (r: PoolDirectWithdrawReview): TxDetails => ({ kind: "receive", amount: ethExact(r.netPayoutWei), token: "ETH", recipient: r.target, initiator: "you" }),
  ragequit: (r: PoolRagequitReview): TxDetails => ({ kind: "receive", amount: ethExact(r.principalWei), token: "ETH", recipient: r.target, initiator: "you" }),
};
