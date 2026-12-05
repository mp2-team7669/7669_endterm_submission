/**
 * Result screen for a real send or swap. While the transaction waits for its block it says
 * "Sending…" (spinner) with its live status from the 4-second checks (`progress`: in the mempool, or
 * in a block with its confirmations); once confirmed it shows "View on Etherscan", which opens the
 * explorer in the browser. An unclear result is never re-signed: the screen says to check the explorer first.
 */
import { useState, type ReactNode } from "react";
import { Icon } from "@/components/Icon";
import { shortenAddress } from "@/components/AddressChip";
import { openExternal } from "@/lib/opener";
import type { TxOutcome } from "../api";
import { SuccessView } from "./shared";
import styles from "./actions.module.css";

const titles: Record<"send" | "swap", Record<TxOutcome["state"], string>> = {
  send: { pending: "Sending…", confirmed: "Sent", reverted: "Send failed", rejected: "Not sent", unclear: "Sending unclear" },
  swap: { pending: "Swapping…", confirmed: "Swap complete", reverted: "Swap failed", rejected: "Swap not sent", unclear: "Swap unclear" },
};

const notes: Record<TxOutcome["state"], string> = {
  pending: "Waiting for confirmation on Sepolia. You can close this; it keeps going.",
  confirmed: "Confirmed on Sepolia.",
  reverted: "It failed on chain. Only the network fee was spent.",
  rejected: "The network refused it, so nothing was sent.",
  unclear: "It may still go through. Check the explorer before trying again.",
};

interface TxResultProps {
  outcome: TxOutcome;
  kind: "send" | "swap";
  /** The live status while pending (progressLine in ../format.ts); null until the first check answers. */
  progress?: string | null;
  onDone: () => void;
  children?: ReactNode;
}

export function TxResult({ outcome, kind, progress = null, onDone, children }: TxResultProps) {
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const failed = outcome.state === "reverted" || outcome.state === "rejected" || outcome.state === "unclear";
  // The explorer link: once confirmed, and for outcomes worth checking there.
  const showLink = Boolean(outcome.explorerUrl) && outcome.state !== "pending" && outcome.state !== "rejected";

  async function openLink() {
    const r = await openExternal(outcome.explorerUrl);
    setLinkNote(r === "copied" ? "Link copied: paste it in your browser." : r === "failed" ? "Couldn't open the link." : null);
  }

  return (
    <SuccessView title={titles[kind][outcome.state]} onDone={onDone} status={outcome.state === "pending" ? "pending" : failed ? "error" : "done"}>
      {children}
      <p className={failed ? styles.error : styles.small} role="status">
        {outcome.atomicSwap && outcome.state === "pending"
          ? "Waiting for verified swap output. Reopen Transaction history to check later."
          : notes[outcome.state]}
        {outcome.detail && failed ? ` (${outcome.detail})` : ""}
      </p>
      {outcome.state === "pending" && progress && (
        <p className={styles.small} aria-live="polite">
          {progress}
        </p>
      )}
      {outcome.bucket && !outcome.bucket.saved && (
        <p className={styles.error} role="status">
          The payment was sent, but it couldn't be filed under its bucket: {outcome.bucket.error}
        </p>
      )}
      {outcome.hash && (
        <p className={styles.small}>
          Transaction <span className={styles.mono}>{shortenAddress(outcome.hash, 8, 6)}</span>
        </p>
      )}
      {showLink && (
        <button type="button" className={styles.explorerLink} onClick={() => void openLink()}>
          View on Etherscan <Icon name="arrowUpRight" size={16} strokeWidth={2.2} />
        </button>
      )}
      {linkNote && <p className={styles.small}>{linkNote}</p>}
    </SuccessView>
  );
}
