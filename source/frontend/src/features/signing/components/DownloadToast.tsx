/** Bottom-right note after a file is saved: its name and folder, with Open file and Open in folder. Closes itself after 5 s. */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/Icon";
import { openSaved, showSaved, type SavedFile } from "@/lib/downloads";
import styles from "./DownloadToast.module.css";

export function DownloadToast({ file, onClose }: { file: SavedFile; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const t = setTimeout(() => close.current(), 5000);
    return () => clearTimeout(t);
  }, []);

  async function run(action: (f: SavedFile) => Promise<unknown>) {
    setError(null);
    try {
      await action(file);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return createPortal(
    <div className={styles.toast} role="status">
      <Icon name="check" size={22} strokeWidth={2.4} className={styles.icon} />
      <div className={styles.text}>
        <p className={styles.name} title={file.name}>
          {file.name}
        </p>
        <p className={styles.folder} title={file.folder}>
          Saved to {file.folder}
        </p>
        {error && <p className={styles.error}>{error}</p>}
        <div className={styles.actions}>
          {file.canOpen && (
            <button type="button" className={styles.action} onClick={() => void run(openSaved)}>
              Open file
            </button>
          )}
          <button type="button" className={styles.action} onClick={() => void run(showSaved)}>
            Open in folder
          </button>
        </div>
      </div>
      <button type="button" className={styles.close} onClick={onClose} aria-label="Close">
        <Icon name="close" size={18} strokeWidth={2.2} />
      </button>
    </div>,
    document.body,
  );
}
