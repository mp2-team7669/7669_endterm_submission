/**
 * The bottom of a review card: the Sign / Cancel buttons while it waits for you, then what happened.
 * A sent transaction shows a small version of the Send screen's result icon next to its line: a
 * spinner while the network works on it (plain text), then a green tick (green text) or a red
 * cross (red text).
 */
import { useState } from "react";
import { Icon } from "@/components/Icon";
import { openExternal } from "@/lib/opener";
import type { ReviewStatus } from "./ReviewCard";
import styles from "./ReviewCard.module.css";

interface ReviewFooterProps {
  status: ReviewStatus;
  note: string | undefined;
  explorerUrl?: string | null | undefined;
  button: string;
  signDisabledReason?: string | null;
  onSign: () => void;
  onCancel: () => void;
}

/** Fallback lines when the card has no note of its own. */
const DEFAULT_NOTE: Record<Exclude<ReviewStatus, "ready">, string> = {
  pending: "Sent. Waiting for the network to confirm it…",
  confirmed: "Confirmed on the network.",
  failed: "It wasn't sent.",
  unclear: "Sent, but the network hasn't confirmed it yet. Check Transaction history before trying again.",
  cancelled: "Cancelled. Nothing was signed.",
  expired: "This draft expired before it was signed, so nothing was signed. Ask Mittens again for fresh numbers.",
};

export function ReviewFooter({ status, note, explorerUrl = null, button, signDisabledReason = null, onSign, onCancel }: ReviewFooterProps) {
  const [linkNote, setLinkNote] = useState<string | null>(null);
  if (status === "ready") {
    return (
      <>
        {note && <p className={styles.outcome}>{note}</p>}
        <div className={styles.actions}>
          <button type="button" className={styles.secondary} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className={styles.primary} onClick={onSign} disabled={Boolean(signDisabledReason)}>
            <Icon name="lock" size={16} /> {button}
          </button>
        </div>
        <p className={styles.note}>{signDisabledReason ?? "Nothing is signed until you enter your PIN."}</p>
      </>
    );
  }
  // cancelled and expired fall back to the default text: a note from an earlier step doesn't apply any more
  const text = status === "cancelled" || status === "expired" ? DEFAULT_NOTE[status] : (note ?? DEFAULT_NOTE[status]);
  const showExplorer = Boolean(explorerUrl) && status !== "cancelled" && status !== "expired";

  async function openExplorer() {
    if (!explorerUrl) return;
    const r = await openExternal(explorerUrl);
    setLinkNote(r === "copied" ? "Link copied: paste it in your browser." : r === "failed" ? "Couldn't open the link." : null);
  }

  return (
    <>
      <p className={styles.outcome} data-status={status} role="status">
        <StatusIcon status={status} />
        <span>{text}</span>
      </p>
      {showExplorer && (
        <div className={styles.explorerWrap}>
          <button type="button" className={styles.explorerLink} onClick={() => void openExplorer()}>
            View on Etherscan <Icon name="arrowUpRight" size={16} strokeWidth={2.2} />
          </button>
          {linkNote && <p className={styles.linkNote}>{linkNote}</p>}
        </div>
      )}
    </>
  );
}

/** Spinner / tick / cross in a small circle, as on the Send screen's result. None for cancelled and expired. */
function StatusIcon({ status }: { status: Exclude<ReviewStatus, "ready"> }) {
  if (status === "pending") {
    return (
      <span className={styles.statusIcon} data-status="pending" aria-hidden="true">
        <span className={styles.spinner} />
      </span>
    );
  }
  if (status === "confirmed" || status === "failed") {
    return (
      <span className={styles.statusIcon} data-status={status} aria-hidden="true">
        <Icon name={status === "confirmed" ? "check" : "close"} size={12} strokeWidth={3} />
      </span>
    );
  }
  if (status === "unclear") return <Icon name="info" size={18} className={styles.unclearIcon} />;
  return null;
}
