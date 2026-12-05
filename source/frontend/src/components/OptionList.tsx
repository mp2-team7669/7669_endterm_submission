import type { ReactNode } from "react";
import { Icon } from "./Icon";
import styles from "./OptionList.module.css";

export interface Option<T extends string> {
  value: T;
  label: string;
  description?: string;
  /** Greyed out and not selectable; `action` is the way to make it usable (a link under the option). */
  disabled?: boolean;
  action?: { label: string; onClick: () => void };
}

interface OptionListProps<T extends string> {
  heading: string;
  options: Option<T>[];
  value: T | null;
  onSelect: (value: T) => void;
  /** Extra content under the options (e.g. "Download another model"). */
  footer?: ReactNode;
}

/** "Choose model" style list: title + description per option, the selected one filled with a check. */
export function OptionList<T extends string>({ heading, options, value, onSelect, footer }: OptionListProps<T>) {
  return (
    <div className={styles.list}>
      <p className={styles.heading}>{heading}</p>
      <ul role="listbox" aria-label={heading} className={styles.options}>
        {options.map((o) => {
          const selected = o.value === value;
          return (
            <li key={o.value} role="none">
              <button type="button" role="option" aria-selected={selected} aria-disabled={o.disabled || undefined} disabled={o.disabled} className={selected ? `${styles.option} ${styles.selected}` : styles.option} onClick={() => onSelect(o.value)}>
                <span className={styles.label}>
                  {o.label}
                  {selected && <Icon name="check" size={16} strokeWidth={2.4} />}
                </span>
                {o.description && <span className={styles.description}>{o.description}</span>}
              </button>
              {o.disabled && o.action && (
                <button type="button" className={styles.optionAction} onClick={o.action.onClick}>
                  {o.action.label}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {footer}
    </div>
  );
}
