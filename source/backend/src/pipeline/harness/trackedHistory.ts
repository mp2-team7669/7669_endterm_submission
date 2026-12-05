// @pipeline decider
/**
 * The wallet's recorded transactions (Rust's list_tracked_transactions) as the two things that read them: the
 * summary tools the model may call (counts and sizes only) and "same as last time" (appRepeat.ts, exact values,
 * used by code alone).
 */
import type { TrackedTx } from "../../platform/types";
import type { ActivityTx } from "../../tools/llm/activity";
import type { PastPayment } from "./appRepeat";

type Status = "confirmed" | "pending" | "failed";
export const statusOf = (s: string): Status => (s === "pending" ? "pending" : s === "dropped" || s === "failed" ? "failed" : "confirmed");

export const toActivity = (txs: readonly TrackedTx[]): ActivityTx[] =>
  txs.map((t) => ({
    to: t.recipient ?? undefined,
    amount: t.amount ?? "",
    token: t.asset ?? "ETH",
    status: statusOf(t.status),
    createdAt: t.createdAt ?? 0,
    bucketId: t.bucketId ?? undefined,
  }));

export const toPayments = (txs: readonly TrackedTx[]): PastPayment[] =>
  txs.map((t) => ({ to: t.recipient ?? undefined, amount: t.amount ?? "", token: t.asset ?? "ETH", status: statusOf(t.status), at: t.createdAt ?? 0 }));
