import type { SyntheticEvent } from "react";
import styles from "../onboarding.module.css";

/** Cancels copy, cut, drag and the right-click menu, so the words never reach the clipboard. */
const block = (e: SyntheticEvent) => e.preventDefault();

/**
 * Numbered recovery words. `hidden` blurs them (the "Hide" toggle on the phrase screen).
 * The words can't be selected or copied: they're meant to be written on paper, and anything on the
 * clipboard can be read by other apps and clipboard-sync services.
 */
export function WordGrid({ words, hidden }: { words: string[]; hidden?: boolean }) {
  return (
    <ol
      className={`${styles.wordGrid} ${styles.noCopy} ${hidden ? styles.blurred : ""}`}
      style={{ margin: 0, padding: 0, listStyle: "none" }}
      aria-hidden={hidden}
      onCopy={block}
      onCut={block}
      onDragStart={block}
      onContextMenu={block}
    >
      {words.map((w, i) => (
        <li key={i} className={styles.word}>
          <span className={styles.wordIndex}>{String(i + 1).padStart(2, "0")}</span> {w}
        </li>
      ))}
    </ol>
  );
}

/**
 * Editable grid for typing a phrase word by word. Pasting the whole phrase into any cell spreads it
 * across the cells. `masked` hides the words (the eye toggle above the grid).
 */
export function WordInputGrid({ words, onChange, masked }: { words: string[]; onChange: (words: string[]) => void; masked?: boolean }) {
  function setAt(i: number, value: string) {
    const parts = value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const next = [...words];
    if (parts.length > 1) parts.forEach((p, k) => i + k < next.length && (next[i + k] = p));
    else next[i] = value.trim().toLowerCase();
    onChange(next);
  }

  return (
    <div className={styles.wordGrid}>
      {words.map((w, i) => (
        <label key={i} className={styles.word}>
          <span className={styles.wordIndex}>{String(i + 1).padStart(2, "0")}</span>
          <input
            type={masked ? "password" : "text"}
            autoComplete="off"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            aria-label={`Word ${i + 1}`}
            value={w}
            onChange={(e) => setAt(i, e.target.value)}
          />
        </label>
      ))}
    </div>
  );
}
