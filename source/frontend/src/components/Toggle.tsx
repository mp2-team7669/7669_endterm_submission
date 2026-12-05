import styles from "./components.module.css";

/** On/off switch (the indigo pill in the Figma "Before we begin" screen). */
export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`${styles.toggle} ${checked ? styles.toggleOn : ""}`} onClick={() => onChange(!checked)}>
      <span />
    </button>
  );
}
