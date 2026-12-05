import type { ReactNode } from "react";
import { motion, pressable } from "@/components/motion";
import { icons } from "@/lib/images";
import styles from "./components.module.css";

/** A full-width selectable row: icon, title, chevron. Used for "Create a new wallet ›" style choices. */
export function ChoiceCard(props: { icon?: ReactNode; title: string; selected?: boolean; onClick: () => void }) {
  return (
    <motion.button type="button" {...pressable} className={`${styles.choice} ${props.selected ? styles.choiceSelected : ""}`} aria-pressed={props.selected} onClick={props.onClick}>
      {props.icon && <span className={styles.choiceIcon}>{props.icon}</span>}
      <span className={styles.choiceTitle}>{props.title}</span>
      <img src={icons.chevronRight} alt="" width={20} height={20} />
    </motion.button>
  );
}
