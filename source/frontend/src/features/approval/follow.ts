/**
 * Follows a sent transaction (send or swap) until the network settles it, as the Send screen does
 * (features/actions watchTx: checks every 4 s, for 3 minutes at most). Each check is reported as a
 * SignResult for the card: while pending, its live status ("Sent. In block 12,205,179 · 1 of 3
 * confirmations"), then the final state. Still pending after that: `unclear` (it may confirm later;
 * it is never signed again). A speed-up is followed to its new hash; a transaction replaced by another
 * one, or by one PAWS couldn't identify, says so (`replaced`). Once settled, balances are loaded again.
 */
import { progressLine, watchTx, type TxOutcome } from "@/features/actions";
import { useHoldingsStore } from "@/features/wallet";
import { fromOutcome, type SignResult } from "./sign";

const REPLACED_NOTE = {
  other: "This transaction was replaced or dropped, so it won't go through. Nothing was sent by it.",
  unidentified: "This transaction was replaced, and I couldn't tell by what. Check Transaction history before trying again.",
} as const;

export async function followTx(out: TxOutcome, from: string, onUpdate: (r: SignResult) => void, isActive: () => boolean): Promise<void> {
  let last: TxOutcome["state"] = out.state;
  await watchTx(
    out,
    (state, s, actualSwapOutput) => {
      last = state;
      if (!isActive()) return;
      const live = state === "pending" ? progressLine(s) : null;
      const r = s?.replacement;
      // Gone: dropped with its nonce still free, or its nonce used by another transaction → it didn't pay.
      const replaced = state !== "unclear" || !r ? undefined : r.kind === "other" || r.kind === "unmined" ? "other" : "unidentified";
      if (state === "confirmed" && out.atomicSwap && actualSwapOutput) {
        return onUpdate({ status: "confirmed", note: "Received " + actualSwapOutput + " " + out.atomicSwap.tokenOut + "." });
      }
      if (live) return onUpdate({ status: "pending", note: `Sent. ${live}` });
      onUpdate(replaced ? { status: "unclear", note: REPLACED_NOTE[replaced], replaced } : fromOutcome({ ...out, state }));
    },
    isActive,
  );
  if (!isActive()) return;
  if (last === "pending") onUpdate(fromOutcome({ ...out, state: "unclear" }));
  void useHoldingsStore.getState().load(from);
}
