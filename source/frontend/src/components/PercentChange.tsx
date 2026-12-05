import styles from "./PercentChange.module.css";

/** +2.4% in green, −1.2% in red, +0.0% in green (as in the design). */
export function PercentChange({ value, className }: { value: number; className?: string }) {
  const negative = value < 0;
  const text = `${negative ? "−" : "+"}${Math.abs(value).toFixed(1)}%`;
  return <span className={[styles.change, negative ? styles.negative : styles.positive, className].filter(Boolean).join(" ")}>{text}</span>;
}
