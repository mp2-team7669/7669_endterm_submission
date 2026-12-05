import { useEffect, useState, type FormEvent } from "react";
import { Modal } from "@/components/Modal";
import styles from "./NameDialog.module.css";

const MAX_NAME = 32;

interface NameDialogProps {
  open: boolean;
  /** "Add an account to My Wallet", "Rename wallet" */
  title: string;
  /** Field label: "Account name", "Wallet name" */
  label: string;
  /** Pre-filled value ("Account 4", the current name). */
  initial: string;
  confirmLabel: string;
  /** Names already used in the same list; the new name must differ from them. */
  taken?: string[];
  onCancel: () => void;
  onConfirm: (name: string) => void;
  /** Saving in the backend: the button shows "Saving…" and the form is locked. */
  busy?: boolean;
  /** The backend refused (shown under the field). */
  serverError?: string | null;
}

/** Figma "Add an account to My Wallet" dialog: one name field, the main action on the left, Cancel on the right. */
export function NameDialog({
  open,
  title,
  label,
  initial,
  confirmLabel,
  taken = [],
  onCancel,
  onConfirm,
  busy = false,
  serverError = null,
}: NameDialogProps) {
  const [name, setName] = useState(initial);
  useEffect(() => {
    if (open) setName(initial);
  }, [open, initial]);

  const trimmed = name.trim();
  const error = !trimmed
    ? "Enter a name."
    : trimmed.length > MAX_NAME
      ? `Use ${MAX_NAME} characters or fewer.`
      : taken.some(
            (t) => t.toLowerCase() === trimmed.toLowerCase() && t !== initial,
          )
        ? "That name is already used."
        : null;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!error && !busy) onConfirm(trimmed);
  }

  return (
    <Modal open={open} onClose={onCancel} title={title}>
      <form className={styles.form} onSubmit={submit}>
        <label className={styles.field}>
          <span className={styles.label}>{label}</span>
          <input
            className={styles.input}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={MAX_NAME + 8}
            autoFocus
            disabled={busy}
            aria-invalid={!!error && name !== initial}
          />
        </label>
        {error && name !== initial && <p className={styles.error}>{error}</p>}
        {serverError && (
          <p className={styles.error} role="alert">
            {serverError}
          </p>
        )}
        <div className={styles.actions}>
          <button type="submit" className={styles.confirm} disabled={!!error || busy}>
            {busy ? "Saving…" : confirmLabel}
          </button>
          <button type="button" className={styles.cancel} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
