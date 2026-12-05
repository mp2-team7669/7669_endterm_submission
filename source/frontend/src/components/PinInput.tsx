import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import styles from "./components.module.css";

export const PIN_LENGTH = 4;

/**
 * Four single-digit boxes with a show/hide toggle. The value is one string of digits;
 * typing moves to the next box, Backspace on an empty box moves back, and pasting fills them all.
 * Reused later by the "Enter your PIN" approval modal (Buy / Swap / Send).
 */
export function PinInput(props: {
  value: string;
  onChange: (pin: string) => void;
  label?: string;
  autoFocus?: boolean;
  focusTrigger?: number;
  invalid?: boolean;
  onComplete?: () => void;
}) {
  const { value, onChange, label, autoFocus, focusTrigger, invalid } = props;
  const [visible, setVisible] = useState(false);
  const boxes = useRef<(HTMLInputElement | null)[]>([]);

  useEffect(() => {
    if (focusTrigger) boxes.current[0]?.focus();
  }, [focusTrigger]);

  function set(next: string) {
    const pin = next.replace(/[^0-9]/g, "").slice(0, PIN_LENGTH);
    onChange(pin);
    boxes.current[Math.min(pin.length, PIN_LENGTH - 1)]?.focus();
    if (pin.length === PIN_LENGTH) props.onComplete?.();
  }

  return (
    <div className={styles.field}>
      {label && <span className={styles.label}>{label}</span>}
      <div className={styles.pinRow}>
        {Array.from({ length: PIN_LENGTH }, (_, i) => (
          <input
            key={i}
            ref={(el) => {
              boxes.current[i] = el;
            }}
            className={`${styles.pinBox} ${invalid ? styles.invalid : ""}`}
            type={visible ? "text" : "password"}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            aria-label={`${label ?? "PIN"} digit ${i + 1}`}
            autoFocus={autoFocus && i === 0}
            value={value[i] ?? ""}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => {
              const typed = e.target.value.replace(/[^0-9]/g, "");
              if (typed.length > 1) return set(value.slice(0, i) + typed); // paste
              set(value.slice(0, i) + typed + value.slice(i + 1));
            }}
            onKeyDown={(e) => {
              if (e.key === "Backspace" && !value[i] && i > 0) {
                e.preventDefault();
                set(value.slice(0, i - 1));
              }
            }}
          />
        ))}
        <button type="button" className={styles.iconButton} onClick={() => setVisible((v) => !v)} aria-label={visible ? "Hide PIN" : "Show PIN"}>
          <Icon name={visible ? "eye" : "eyeOff"} size={22} />
        </button>
      </div>
    </div>
  );
}
