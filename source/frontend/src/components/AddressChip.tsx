import { useEffect, useState } from "react";
import { copyText } from "@/lib/clipboard";
import { icons } from "@/lib/images";
import { square } from "@/lib/scale";
import styles from "./AddressChip.module.css";

/** 0x71C7656EC7ab88b098defB751B7401B5f6d89A4E → 0x71C…9A4E */
export function shortenAddress(address: string, head = 5, tail = 4): string {
  if (address.length <= head + tail + 1) return address;
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

interface AddressChipProps {
  address: string;
}

/** Shortened address with a copy button. */
export function AddressChip({ address }: AddressChipProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);

  async function copy() {
    if (await copyText(address)) setCopied(true);
  }

  return (
    <button
      type="button"
      className={copied ? `${styles.chip} ${styles.copied}` : styles.chip}
      onClick={copy}
      title={address}
      aria-label={`Copy address ${address}`}
    >
      {copied ? (
        // The chip turns into the green "Copied" box for a moment (the app-wide copy confirmation).
        <span role="status">Copied</span>
      ) : (
        <>
          <span className={styles.text}>{shortenAddress(address)}</span>
          <img src={icons.copy} alt="" width={18} height={18} style={square(18)} draggable={false} />
        </>
      )}
    </button>
  );
}
