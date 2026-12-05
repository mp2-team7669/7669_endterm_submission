import { useState } from "react";
import { Modal } from "@/components/Modal";
import { PinInput, PIN_LENGTH } from "@/components/PinInput";
import {
  ethFromWei,
  poolApproveDirectWithdraw,
  poolPrepareDirectWithdraw,
  poolReconcile,
  poolSubmitDirectWithdraw,
  weiFromEth,
  type PoolDirectWithdrawReview,
} from "@/features/settings/poolApi";
import styles from "@/features/settings/components/StealthPanel.module.css";

function short(hex: string): string {
  return hex.length > 14 ? `${hex.slice(0, 8)}…${hex.slice(-6)}` : hex;
}

function initialDepositTx(wallet: string, txHash: string | null): string {
  if (txHash) return txHash;
  try {
    return localStorage.getItem(`paws:pool:lastDepositTx:${wallet}`) ?? "";
  } catch {
    return "";
  }
}

export interface PoolWithdrawPrefill {
  wallet: string;
  txHash: string | null;
  amountEth: string | null;
  amountWei: string | null;
}

export function PoolWithdrawCard({
  prefill,
  latest,
}: {
  prefill: PoolWithdrawPrefill;
  latest: boolean;
}) {
  const [txHash, setTxHash] = useState(() => initialDepositTx(prefill.wallet, prefill.txHash));
  const [commitment, setCommitment] = useState("");
  const [amountEth, setAmountEth] = useState(prefill.amountEth ?? "");
  const [dialog, setDialog] = useState<
    | { kind: "prepare"; txHash: string; commitment: string; amountWei: string }
    | { kind: "review"; review: PoolDirectWithdrawReview }
    | null
  >(null);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<string | null>(null);

  function openPrepare() {
    setError("");
    const trimmedTx = txHash.trim();
    if (!trimmedTx) {
      setError("Enter the deposit transaction hash for the note you want to withdraw.");
      return;
    }
    try {
      const amountWei = weiFromEth(amountEth);
      setPin("");
      setDialog({
        kind: "prepare",
        txHash: trimmedTx,
        commitment: commitment.trim(),
        amountWei,
      });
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
        const review = await poolPrepareDirectWithdraw(
          prefill.wallet,
          dialog.txHash,
          dialog.amountWei,
          entered,
          dialog.commitment || null,
        );
        setDialog({ kind: "review", review });
      } else {
        const signed = await poolApproveDirectWithdraw(prefill.wallet, dialog.review.digest, entered);
        setStatus(`Signed (${short(signed.hash)}), submitting…`);
        await poolSubmitDirectWithdraw(prefill.wallet, signed.hash, false);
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
    <div className={styles.block} data-testid="pool-withdraw-card">
      <strong>Direct Privacy Pool withdrawal draft</strong>
      <p className={styles.help}>
        Pays your wallet&apos;s main account directly. Main account is the on-chain sender and pays gas.
      </p>
      <label className={styles.field}>
        Deposit transaction hash
        <input
          className={styles.select}
          type="text"
          value={txHash}
          disabled={!latest || busy || Boolean(status)}
          onChange={(e) => setTxHash(e.target.value)}
          placeholder="0x…"
        />
      </label>
      <label className={styles.field}>
        Commitment (optional, for multi-note receipts)
        <input
          className={styles.select}
          type="text"
          value={commitment}
          disabled={!latest || busy || Boolean(status)}
          onChange={(e) => setCommitment(e.target.value)}
          placeholder="0x…"
        />
      </label>
      <label className={styles.field}>
        Amount (ETH)
        <input
          className={styles.select}
          type="text"
          value={amountEth}
          disabled={!latest || busy || Boolean(status)}
          onChange={(e) => setAmountEth(e.target.value)}
          placeholder="0.001"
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
            {latest ? "Review & approve withdrawal" : "Discarded"}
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
          title={dialog.kind === "prepare" ? "Prepare direct withdrawal" : "Approve direct withdrawal"}
          description={
            dialog.kind === "prepare"
              ? `Recover note from ${short(dialog.txHash)} and prepare direct withdrawal of ${ethFromWei(dialog.amountWei)} ETH to your main account.`
              : `On-chain sender: ${short(dialog.review.sender)} (main account). Payout ${ethFromWei(dialog.review.netPayoutWei)} ETH to main ${short(dialog.review.recipientMain)} (change: ${ethFromWei(dialog.review.expectedChangeWei)} ETH, max network fee: ${ethFromWei(dialog.review.maxNetworkFeeWei)} ETH).`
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
                {busy ? "Working…" : dialog.kind === "prepare" ? "Prepare withdrawal" : "Approve & submit"}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
