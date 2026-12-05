import { useState } from "react";
import { Modal } from "@/components/Modal";
import { PinInput, PIN_LENGTH } from "@/components/PinInput";
import {
  ethFromWei,
  poolApproveDeposit,
  poolPrepareDeposit,
  poolReconcile,
  poolSubmitDeposit,
  weiFromEth,
  type PoolDepositReview,
} from "@/features/settings/poolApi";
import styles from "@/features/settings/components/StealthPanel.module.css";

function short(hex: string): string {
  return hex.length > 14 ? `${hex.slice(0, 8)}…${hex.slice(-6)}` : hex;
}

export interface PoolDepositPrefill {
  wallet: string;
  fromStealth: string;
  amountEth: string | null;
  amountWei: string | null;
  stealthBalanceWei: string;
  minimumDepositWei: string;
}

export function PoolDepositCard({
  prefill,
  latest,
}: {
  prefill: PoolDepositPrefill;
  latest: boolean;
}) {
  const [amountEth, setAmountEth] = useState(
    prefill.amountEth ?? ethFromWei(prefill.minimumDepositWei || prefill.stealthBalanceWei),
  );
  const [dialog, setDialog] = useState<
    | { kind: "prepare"; amountWei: string }
    | { kind: "review"; review: PoolDepositReview }
    | null
  >(null);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<string | null>(null);

  function openPrepare() {
    setError("");
    try {
      const amountWei = weiFromEth(amountEth);
      if (BigInt(prefill.minimumDepositWei) > 0n && BigInt(amountWei) < BigInt(prefill.minimumDepositWei)) {
        setError(`Minimum deposit is ${ethFromWei(prefill.minimumDepositWei)} ETH.`);
        return;
      }
      if (BigInt(amountWei) > BigInt(prefill.stealthBalanceWei)) {
        setError(`Stealth address holds ${ethFromWei(prefill.stealthBalanceWei)} ETH.`);
        return;
      }
      setPin("");
      setDialog({ kind: "prepare", amountWei });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function submitDialogPin() {
    if (!dialog || pin.length !== PIN_LENGTH || busy) return;
    const entered = pin;
    setPin("");
    setBusy(true);
    setError("");
    try {
      if (dialog.kind === "prepare") {
        const review = await poolPrepareDeposit(
          prefill.wallet,
          prefill.fromStealth,
          dialog.amountWei,
          entered,
        );
        setDialog({ kind: "review", review });
      } else {
        const signed = await poolApproveDeposit(prefill.wallet, dialog.review.digest, entered);
        setStatus(`Signed (${short(signed.hash)}), submitting…`);
        await poolSubmitDeposit(prefill.wallet, signed.hash, false);
        setStatus(`Submitted (${short(signed.hash)}) — awaiting finality.`);
        const rec = await poolReconcile(prefill.wallet).catch(() => null);
        if (rec?.status === "confirmed") {
          setStatus(`Confirmed on Sepolia (${short(signed.hash)}).`);
        }
        setDialog(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.block} data-testid="pool-deposit-card">
      <strong>Privacy Pool deposit draft</strong>
      <p className={styles.help}>
        From stealth <code>{short(prefill.fromStealth)}</code> ({ethFromWei(prefill.stealthBalanceWei)} ETH available)
      </p>
      <label className={styles.field}>
        Amount (ETH)
        <input
          className={styles.select}
          type="text"
          value={amountEth}
          disabled={!latest || busy || Boolean(status)}
          onChange={(e) => setAmountEth(e.target.value)}
        />
      </label>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {status && (
        <p className={styles.note} role="status">
          {status}
        </p>
      )}
      {!status && (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.primary}
            disabled={!latest || busy}
            onClick={openPrepare}
          >
            {latest ? "Review & approve deposit" : "Discarded"}
          </button>
        </div>
      )}

      {dialog && (
        <Modal
          open
          onClose={() => {
            setDialog(null);
            setPin("");
          }}
          title={dialog.kind === "prepare" ? "Prepare pool deposit" : "Approve pool deposit"}
          description={
            dialog.kind === "prepare"
              ? `Generate ZK proof to deposit ${ethFromWei(dialog.amountWei)} ETH from ${short(prefill.fromStealth)}.`
              : `From stealth ${short(dialog.review.fromStealth)} -> Pool. Principal: ${ethFromWei(dialog.review.principalWei)} ETH, Vetting fee: ${ethFromWei(dialog.review.vettingFeeWei)} ETH, Max network fee: ${ethFromWei(dialog.review.maxFeeWei)} ETH.`
          }
          size="md"
          showClose
        >
          <div className={styles.dialog}>
            <PinInput
              label="PIN"
              value={pin}
              onChange={setPin}
              autoFocus
              invalid={Boolean(error)}
              onComplete={() => void submitDialogPin()}
            />
            {error && (
              <p className={styles.error} role="alert">
                {error}
              </p>
            )}
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.button}
                onClick={() => {
                  setDialog(null);
                  setPin("");
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.primary}
                disabled={busy || pin.length !== PIN_LENGTH}
                onClick={() => void submitDialogPin()}
              >
                {busy ? "Working…" : dialog.kind === "prepare" ? "Prepare deposit" : "Approve & submit"}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
