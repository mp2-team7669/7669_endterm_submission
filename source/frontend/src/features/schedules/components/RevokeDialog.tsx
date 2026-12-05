import { useState } from "react";
import { Modal } from "@/components/Modal";
import { PinApproval } from "@/features/actions";
import { executeGrantRevocation, prepareGrantRevocation, type PreparedGrantRevocation } from "../api";
import type { ScheduledPayment } from "../model";
import styles from "./RevokeDialog.module.css";

interface RevokeDialogProps {
  /** The payment being revoked; null = closed. */
  payment: ScheduledPayment | null;
  walletId?: string | null;
  onCancel: () => void;
  onConfirm: (id: string) => Promise<void> | void;
}

/** "Revoke Netflix?" confirmation. Cancels locally, then prepares & PIN-signs on-chain `grants.revoke` when available. */
export function RevokeDialog({ payment, walletId = null, onCancel, onConfirm }: RevokeDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<PreparedGrantRevocation | null>(null);

  async function handleConfirm() {
    if (!payment || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(payment.id);
      if (!walletId) {
        onCancel();
        return;
      }
      try {
        const prepared = await prepareGrantRevocation(walletId, payment.id);
        setPendingRevoke(prepared);
        onCancel();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.toLowerCase().includes("no active") || msg.toLowerCase().includes("nothing to disable")) {
          onCancel();
        } else {
          setError(`Cancelled locally, but on-chain revocation could not be prepared: ${msg}`);
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(pin: string, onStep: (s: string) => void) {
    if (!walletId || !pendingRevoke) return;
    await executeGrantRevocation(walletId, pendingRevoke, pin, onStep);
    setPendingRevoke(null);
  }

  return (
    <>
      <Modal
        open={payment !== null}
        onClose={() => {
          if (!busy) {
            setError(null);
            onCancel();
          }
        }}
        title={payment ? `Revoke ${payment.title}?` : ""}
        description="This stops all future payments locally and disables the schedule's on-chain grants. Past payments aren't affected."
      >
        {error && <p className={styles.error}>{error}</p>}
        <div className={styles.actions}>
          {/* autoFocus: the dialog opens on the safe choice */}
          <button
            type="button"
            className={styles.cancel}
            onClick={() => {
              setError(null);
              onCancel();
            }}
            disabled={busy}
            autoFocus
          >
            {error ? "Close" : "Cancel"}
          </button>
          {!error && (
            <button type="button" className={styles.confirm} onClick={() => void handleConfirm()} disabled={busy}>
              {busy ? "Preparing…" : "Yes"}
            </button>
          )}
        </div>
      </Modal>
      <PinApproval
        size="md"
        open={pendingRevoke !== null}
        review={pendingRevoke?.review ?? null}
        notes={pendingRevoke ? [`Disables ${pendingRevoke.grants} on-chain grant${pendingRevoke.grants === 1 ? "" : "s"} on DelegationManager.`] : []}
        onApprove={handleApprove}
        onCancel={() => setPendingRevoke(null)}
      />
    </>
  );
}
