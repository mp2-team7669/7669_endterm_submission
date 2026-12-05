import { useState } from "react";
import { Modal } from "@/components/Modal";
import { PinApproval } from "@/features/actions";
import { executeFreezeAll, prepareFreezeAll, type PreparedFreeze } from "../api";
import styles from "./RevokeDialog.module.css";

interface FreezeDialogProps {
  open: boolean;
  walletId: string | null;
  onClose: () => void;
  onFrozen: () => void;
}

/** Emergency kill-switch: bumps the agent's NonceEnforcer nonce on-chain (`grants.freeze`) so no existing grant can pay. */
export function FreezeDialog({ open, walletId, onClose, onFrozen }: FreezeDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PreparedFreeze | null>(null);

  async function handleConfirm() {
    if (!walletId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const prepared = await prepareFreezeAll(walletId);
      setPending(prepared);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(pin: string, onStep: (s: string) => void) {
    if (!walletId || !pending) return;
    await executeFreezeAll(walletId, pending, pin, onStep);
    setPending(null);
    onFrozen();
  }

  return (
    <>
      <Modal
        open={open}
        onClose={() => {
          if (!busy) {
            setError(null);
            onClose();
          }
        }}
        title="Freeze all scheduled payments?"
        description="This bumps your Agent Account's on-chain grant nonce so every active scheduled payment and session grant stops immediately."
      >
        {error && <p className={styles.error}>{error}</p>}
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.cancel}
            onClick={() => {
              setError(null);
              onClose();
            }}
            disabled={busy}
            autoFocus
          >
            Cancel
          </button>
          <button type="button" className={styles.confirm} onClick={() => void handleConfirm()} disabled={busy || !walletId}>
            {busy ? "Preparing…" : "Freeze all"}
          </button>
        </div>
      </Modal>
      <PinApproval
        size="md"
        open={pending !== null}
        review={pending?.review ?? null}
        notes={["Bumps Agent Account nonce on NonceEnforcer, invalidating all existing schedule grants."]}
        onApprove={handleApprove}
        onCancel={() => setPending(null)}
      />
    </>
  );
}
