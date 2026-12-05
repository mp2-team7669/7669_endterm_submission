// @pipeline sign
/**
 * The amounts of a batch, worked out from one balance snapshot. The wallet core recomputes them in
 * Rust (frontend/src-tauri/src/signing/batch_amounts.rs) and refuses to sign if any differs by a
 * wei; both are checked against the same vectors (signing/batch_vectors.json).
 *
 * Per asset, in the order the user gave the steps: start from the snapshot balance; for ETH take
 * off the fee reserve (gas limit × max fee per gas) once, before any step; then a fixed step pays
 * its value and a percentage step pays floor(left × basis points / 10000). A step that would pay
 * nothing, or more than is left, stops the batch. Integers only, always rounded down. Browser-safe.
 */

/** "ETH", or a token contract address in lower case. */
export type BatchAsset = string;

export type BatchRule = { fixed: bigint } | { percentBp: number };

export interface BatchAmountStep {
  asset: BatchAsset;
  rule: BatchRule;
}

export type BatchAmountError =
  | { kind: "zero"; step: number }
  | { kind: "insufficient"; step: number; left: bigint }
  | { kind: "bad_percent"; step: number };

export interface BatchAmounts {
  amounts: bigint[];
  /** What was left of each step's asset just before it (the base of a percentage). */
  before: bigint[];
  remaining: Map<BatchAsset, bigint>;
}

const FULL_BP = 10_000;

export function computeBatchAmounts(
  balances: ReadonlyMap<BatchAsset, bigint>,
  feeReserveWei: bigint,
  steps: readonly BatchAmountStep[],
): { ok: true; value: BatchAmounts } | { ok: false; error: BatchAmountError } {
  const left = new Map(balances);
  const eth = left.get("ETH");
  if (eth !== undefined) left.set("ETH", eth > feeReserveWei ? eth - feeReserveWei : 0n);
  const amounts: bigint[] = [];
  const before: bigint[] = [];
  for (const [step, s] of steps.entries()) {
    const running = left.get(s.asset) ?? 0n;
    before.push(running);
    let amount: bigint;
    if ("fixed" in s.rule) amount = s.rule.fixed;
    else {
      const bp = s.rule.percentBp;
      if (!Number.isInteger(bp) || bp < 1 || bp > FULL_BP) return { ok: false, error: { kind: "bad_percent", step } };
      amount = (running * BigInt(bp)) / BigInt(FULL_BP);
    }
    if (amount === 0n) return { ok: false, error: { kind: "zero", step } };
    if (amount > running) return { ok: false, error: { kind: "insufficient", step, left: running } };
    left.set(s.asset, running - amount);
    amounts.push(amount);
  }
  return { ok: true, value: { amounts, before, remaining: left } };
}

/**
 * A percentage as the user wrote it ("70", "12.5", "33.33") in basis points, or null: at most two
 * decimals (a basis point), more than 0 and at most 100. Extra precision is refused, never rounded.
 */
export function percentToBp(text: string): number | null {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return bp >= 1 && bp <= FULL_BP ? bp : null;
}
