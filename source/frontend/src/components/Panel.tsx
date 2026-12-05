import type { HTMLAttributes } from "react";
import styles from "./Panel.module.css";

interface PanelProps extends HTMLAttributes<HTMLElement> {
  /** "warm": peach gradient (wallet column). "plain": cream (chat column). "inset": card inside a panel. "menu": side-menu pages. */
  variant?: "warm" | "plain" | "inset" | "menu";
  as?: "section" | "div" | "aside";
}

/** Rounded surface used for the two home columns and the cards inside them. */
export function Panel({ variant = "plain", as: Tag = "section", className, ...rest }: PanelProps) {
  return <Tag className={[styles.panel, styles[variant], className].filter(Boolean).join(" ")} {...rest} />;
}
