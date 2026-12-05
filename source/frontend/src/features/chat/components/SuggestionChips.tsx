import { useState } from "react";
import { Icon } from "@/components/Icon";
import { enter, motion, pressable } from "@/components/motion";
import styles from "./SuggestionChips.module.css";

/** The phone shows this many prompts, the rest behind "More suggestions". */
const PHONE_SHOWN = 4;

/** Grid of starter prompts: two columns on the home screen, one on the menu screens. */
export function SuggestionChips({ prompts, onPick, columns = 2 }: { prompts: string[]; onPick: (prompt: string) => void; columns?: 1 | 2 }) {
  const [all, setAll] = useState(false);
  const collapsible = Boolean(import.meta.env.VITE_PAWS_PHONE) && prompts.length > PHONE_SHOWN + 1;
  const shown = collapsible && !all ? prompts.slice(0, PHONE_SHOWN) : prompts;
  return (
    <ul className={columns === 1 ? `${styles.grid} ${styles.single}` : styles.grid} aria-label="Suggested questions">
      {shown.map((p, i) => (
        <motion.li key={p} {...enter(0.05 * i)}>
          <motion.button type="button" className={styles.chip} onClick={() => onPick(p)} {...pressable}>
            <span>{p}</span>
            <Icon name="arrowUpRight" size={20} className={styles.arrow} />
          </motion.button>
        </motion.li>
      ))}
      {collapsible && (
        <li>
          <button type="button" className={styles.more} aria-expanded={all} onClick={() => setAll((a) => !a)}>
            {all ? "Fewer suggestions" : `More suggestions (${prompts.length - PHONE_SHOWN})`}
            <Icon name="chevronDown" size={16} strokeWidth={2.2} className={styles.moreIcon} />
          </button>
        </li>
      )}
    </ul>
  );
}
