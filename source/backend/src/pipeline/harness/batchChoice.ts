// @pipeline decider
/**
 * Several payments in one message go together in one transaction from the Agent Account, unless the
 * user says one by one (in their own words, or the fixed option offered when a batch can't be made).
 * The choice is read here, never from the planner's `mode`, so the model can't pick which account pays. Also checks a prepared batch field by field against the planned payments and
 * builds its review card from the batch's exact wei values.
 */
import { formatEther, getAddress, isAddress, parseEther } from "viem";
import { z } from "zod";
import type { Issue, ReviewCard, ReviewRecipient } from "../../schemas/harness";
import type { BatchDraft } from "../../platform/types";

export type BatchChoice = "separate" | "together";

/** The two answers offered (by code, and by the planner under its prompt rule); each matches its own words below. */
export const ONE_BY_ONE_OPTION = "One by one from this account";
export const TOGETHER_OPTION = "All together from my Agent Account";

/** A question asked longer ago than this is dropped, and the next message is handled as new. */
export const BATCH_ASK_TTL_MS = 10 * 60_000;

const TOGETHER =
  /\b(?:together|at\s+once|in\s+one\s+(?:go|transaction|tx)|single\s+transaction|one\s+transaction|batch(?:ed)?|atomic(?:ally)?|agent\s+acc(?:ount)?|ek\s+saath)\b/i;
const SEPARATE =
  /\b(?:one\s+by\s+one|one\s+at\s+a\s+time|separately|individually|separate\s+(?:transactions?|txs?|payments?)|this\s+account|main\s+acc(?:ount)?|ek\s+ek\s+karke|alag\s+alag)\b/i;

/** The user's choice in their own words; null when they said neither, or both. */
export function batchChoiceFromWords(text: string): BatchChoice | null {
  const together = TOGETHER.test(text);
  const separate = SEPARATE.test(text);
  return together === separate ? null : together ? "together" : "separate";
}

/**
 * The answer to the batch question: the choice, or "1" / "2" for the options in order. A message with
 * any other digit is a new request (it carries amounts), not an answer.
 */
export function batchAnswer(text: string): BatchChoice | null {
  const t = text.trim();
  if (t === "1") return "separate";
  if (t === "2") return "together";
  return /\d/.test(t) ? null : batchChoiceFromWords(t);
}

const PAYMENT_OPS: Record<string, number> = { send: 1, split_send: 2, broadcast_contacts: 2 };
const OTHER_WRITE_OPS = new Set(["swap", "rebalance", "schedule"]);

/** How many payments a plan makes (a split pays at least two) and whether one batch can carry them all. */
export function paymentShape(ops: readonly string[]): { payments: number; batchable: boolean } {
  return {
    payments: ops.reduce((n, op) => n + (PAYMENT_OPS[op] ?? 0), 0),
    batchable: !ops.some((op) => OTHER_WRITE_OPS.has(op)),
  };
}

const Wei = z.string().regex(/^\d+$/);
const Address = z.string().refine((a) => isAddress(a, { strict: false }), "expected an address");

/** `wallet.agentStatus`: the Agent Account's address and ETH balance (Rust commands/wallet.rs agent_status). */
export const AgentStatus = z.object({ address: Address, balanceWei: Wei, enabled: z.boolean() });
export type AgentStatus = z.infer<typeof AgentStatus>;

/** The fields of `batch.prepare`'s result this module relies on (Rust → bridge batchView). */
export const BatchDraftSchema = z.object({
  id: z.string().min(1),
  from: Address,
  kind: z.enum(["plain", "upgrade", "revoke"]),
  expiresAt: z.number(),
  nonce: z.number(),
  feeReserveWei: Wei,
  payments: z.array(z.object({ to: Address, asset: z.string(), amount: Wei, how: z.string() })),
  totals: z.record(z.string(), Wei),
  publicRecipients: z.array(z.string()),
});

/** One payment as the pipeline resolved and checked it, before the batch was prepared. */
export interface PlannedPayment {
  name: string | null;
  label: ReviewRecipient["label"];
  address: string;
  /** Decimal ETH, as formatted for the step's proposal. */
  amountEth: string;
}

export const plannedTotalWei = (planned: readonly PlannedPayment[]) => planned.reduce((sum, p) => sum + parseEther(p.amountEth), 0n);

/**
 * Why the prepared batch differs from what was planned, or null when it matches: paid from the Agent
 * Account, the same recipients in the same order, ETH only, the exact wei of each fixed amount, and a
 * total equal to their sum.
 */
export function batchMismatch(draft: BatchDraft, planned: readonly PlannedPayment[], agentAddress: string, stealth = false): string | null {
  if (getAddress(draft.from) !== getAddress(agentAddress)) return "it would be paid from a different account";
  if (draft.kind === "revoke") return "it is not a payment batch";
  if (draft.payments.length !== planned.length) return `it has ${draft.payments.length} payments, not ${planned.length}`;
  for (const [i, p] of draft.payments.entries()) {
    const want = planned[i]!;
    const n = i + 1;
    if (p.asset !== "ETH") return `payment ${n} is not ETH`;
    if (p.how !== "fixed") return `payment ${n} is not a fixed amount`;
    if (!stealth && getAddress(p.to) !== getAddress(want.address)) return `payment ${n} goes to a different address`;
    if (BigInt(p.amount) !== parseEther(want.amountEth)) return `payment ${n} has a different amount`;
  }
  if (BigInt(draft.totals["ETH"] ?? "0") !== plannedTotalWei(planned)) return "its total differs from the payments";
  return null;
}

/** The review card for a matched batch: every value from the batch's wei amounts; the payer is the Agent Account. */
export function batchReviewCard(draft: BatchDraft, planned: readonly PlannedPayment[], warnings: readonly Issue[], ethPriceUsd: number | null): ReviewCard {
  const totalWei = BigInt(draft.totals["ETH"] ?? "0");
  const feeWei = BigInt(draft.feeReserveWei);
  const upgrade: Issue[] =
    draft.kind === "upgrade"
      ? [{ code: "batch.upgrade", message: "This is your Agent Account's first batch: signing it also upgrades the account (EIP-7702) so it can pay several people at once. You can undo this later." }]
      : [];
  return {
    action: "send",
    button: "Sign and send",
    recipient: null,
    amount: formatEther(totalWei),
    token: "ETH",
    tokenOut: null,
    expectedOut: null,
    fiatValue: ethPriceUsd === null ? null : `$${(Number(formatEther(totalWei)) * ethPriceUsd).toFixed(2)}`,
    estimatedFee: `${formatEther(feeWei)} ETH`,
    maxTotal: `${formatEther(totalWei + feeWei)} ETH`,
    warnings: [...upgrade, ...warnings],
    batch: {
      from: getAddress(draft.from),
      upgrade: draft.kind === "upgrade",
      payments: draft.payments.map((p, i) => ({ name: planned[i]?.name ?? null, address: getAddress(p.to), amount: `${formatEther(BigInt(p.amount))} ETH` })),
    },
  };
}
