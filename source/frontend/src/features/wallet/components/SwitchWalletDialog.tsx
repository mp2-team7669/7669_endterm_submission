import { useEffect, useState, type FormEvent } from "react";
import { Modal } from "@/components/Modal";
import { PinInput } from "@/components/PinInput";
import { isWrongPinError, recordWrongPinAttempt, resetPinAttempts } from "@/lib/pinLockout";
import { useWalletUiStore } from "@/store/walletUiStore";
import { errorMessage, hasBackend, unlockWallet } from "../api";
import styles from "./NameDialog.module.css";

const PIN_LENGTH = 4;

export interface SwitchTarget {
  /** Backend wallet name (`id`), or the display name for mock wallets. */
  walletId: string;
  /** Name shown in the dialog (may be renamed in the UI). */
  walletName: string;
  /** Account to open after the switch; omitted → the wallet's first account. */
  address?: string;
  /**
   * "unlock": the wallet's 10-minute session ran out while doing something in it (adding or
   * renaming an account, sending). Asks for the PIN without changing the selected account, then
   * calls `onUnlocked` so that action can carry on.
   */
  reason?: "switch" | "unlock";
  onUnlocked?: () => void;
}

interface SwitchWalletDialogProps {
  target: SwitchTarget | null;
  onClose: () => void;
}

/**
 * "Switch to <wallet>": the app goes dark and the PIN is asked in the middle of the screen.
 * The PIN goes straight to wallet.unlock and is cleared right after, right or wrong; it is never
 * stored. In the browser preview (mock wallets, no backend) any 4 digits switch.
 */
export function SwitchWalletDialog({
  target,
  onClose,
}: SwitchWalletDialogProps) {
  const openWallet = useWalletUiStore((s) => s.openWallet);
  const selectAccount = useWalletUiStore((s) => s.selectAccount);
  const markOpened = useWalletUiStore((s) => s.markOpened);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Fresh state every time the dialog opens; nothing of the PIN survives a close.
  useEffect(() => {
    setPin("");
    setError(null);
    setBusy(false);
  }, [target]);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!target || pin.length !== PIN_LENGTH || busy) return;
    setBusy(true);
    setError(null);
    const entered = pin;
    setPin("");
    try {
      if (hasBackend()) {
        const w = await unlockWallet(target.walletId, entered);
        resetPinAttempts();
        const keep = target.reason === "unlock" ? (useWalletUiStore.getState().selectedAddress ?? undefined) : target.address;
        openWallet({ name: w.name, kind: w.kind, accounts: w.accounts, agent: w.agent }, keep);
      } else {
        // Browser preview: mock wallets already have their accounts; just switch.
        const mock = useWalletUiStore
          .getState()
          .wallets.find((w) => (w.id ?? w.name) === target.walletId);
        const address = target.address ?? mock?.accounts[0]?.address;
        markOpened(target.walletId);
        if (address) selectAccount(address);
      }
      onClose();
      target.onUnlocked?.();
    } catch (err) {
      if (isWrongPinError(err)) {
        const res = await recordWrongPinAttempt();
        if (res.locked) {
          onClose();
          return;
        }
        setError(`That PIN didn't work. ${res.remaining} ${res.remaining === 1 ? "attempt" : "attempts"} left before the app locks.`);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      title={target ? (target.reason === "unlock" ? `Unlock ${target.walletName}` : `Switch to ${target.walletName}`) : ""}
      description={
        target
          ? target.reason === "unlock"
            ? `${target.walletName} locked after 10 idle minutes. Enter its PIN to carry on.`
            : `Enter the PIN for ${target.walletName} to open it.`
          : undefined
      }
      backdrop="dark"
    >
      <form className={styles.form} onSubmit={submit}>
        <PinInput
          label="PIN"
          value={pin}
          onChange={setPin}
          autoFocus
          invalid={Boolean(error)}
        />
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <button
            type="submit"
            className={styles.confirm}
            disabled={busy || pin.length !== PIN_LENGTH}
          >
            {busy ? "Opening…" : target?.reason === "unlock" ? "Unlock" : "Switch wallet"}
          </button>
          <button type="button" className={styles.cancel} onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
