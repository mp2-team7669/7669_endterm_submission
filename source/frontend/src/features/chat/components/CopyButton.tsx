/**
 * The small copy button under a chat message. Copies the message's text (lib/clipboard.ts) and
 * shows a tick for a moment so you know it worked. Always visible but quiet, so it works with
 * touch as well as a mouse.
 */
import { useEffect, useState } from "react";
import { CopiedTag } from "@/components/CopiedTag";
import { Icon } from "@/components/Icon";
import { copyText } from "@/lib/clipboard";
import styles from "./CopyButton.module.css";

/** How long the tick stays after copying. */
const COPIED_MS = 1500;

export function CopyButton({ text, label }: { text: string; /** e.g. "Copy your message" */ label: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <button
      type="button"
      className={styles.copy}
      data-copied={copied}
      onClick={() => void copyText(text).then((ok) => setCopied(ok))}
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : "Copy"}
    >
      {copied ? <CopiedTag /> : <Icon name="copy" size={16} strokeWidth={1.8} />}
    </button>
  );
}
