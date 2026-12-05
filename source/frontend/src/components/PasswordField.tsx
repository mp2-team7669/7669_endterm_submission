import { useState } from "react";
import { Icon } from "./Icon";
import styles from "./components.module.css";

// Phone: the app's own eye icons, as in other apps. Desktop keeps its emoji toggle.
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

export interface PasswordRule {
  label: string;
  test: (password: string) => boolean;
}

/** Text input for a password with a show/hide toggle. */
export function PasswordField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  invalid?: boolean;
  /** Phone: a lock icon at the start of the field. */
  leadingIcon?: "lock";
  /** Smaller text for compact screens (Welcome back). */
  small?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <label className={styles.field}>
      <span className={styles.label}>{props.label}</span>
      <span className={`${styles.inputWrap} ${props.invalid ? styles.invalid : ""} ${props.small ? styles.small : ""}`}>
        {PHONE && props.leadingIcon && <Icon name={props.leadingIcon} size={24} strokeWidth={2.2} className={styles.leadIcon} />}
        <input
          className={styles.input}
          type={visible ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          placeholder={props.placeholder}
          autoFocus={props.autoFocus}
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
        />
        <button type="button" className={styles.iconButton} onClick={() => setVisible((v) => !v)} aria-label={visible ? "Hide password" : "Show password"}>
          <Icon name={visible ? "eye" : "eyeOff"} size={22} />
        </button>
      </span>
    </label>
  );
}

/** The rule checklist and a three-segment strength bar shown under a new password. */
export function PasswordStrength({ password, rules }: { password: string; rules: PasswordRule[] }) {
  const passed = rules.filter((r) => r.test(password)).length;
  const level = passed <= 2 ? "Weak" : passed === 3 ? "Fair" : "Strong";
  const filled = !password ? 0 : passed <= 2 ? 1 : passed === 3 ? 2 : 3;
  return (
    <div className={styles.strength}>
      <ul className={styles.rules}>
        {rules.map((r) => (
          <li key={r.label} className={r.test(password) ? styles.rulePassed : undefined}>
            <span aria-hidden>{r.test(password) ? "✓" : "○"}</span> {r.label}
          </li>
        ))}
      </ul>
      <div className={styles.strengthBar} aria-hidden>
        {[0, 1, 2].map((i) => (
          <span key={i} className={i < filled ? styles[`strength${filled}`] : undefined} />
        ))}
      </div>
      {password && <span className={styles.strengthLabel}>{level}</span>}
    </div>
  );
}
