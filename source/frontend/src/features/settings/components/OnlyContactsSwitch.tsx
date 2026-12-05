/**
 * "Only pay people in my address book" (SG-11): saved in Rust's safety preferences, which refuse any other
 * recipient while it is on. Turning it on is a plain save; turning it off asks for the device password,
 * which Rust checks. Used by Settings and the AI agents page.
 */
// @pipeline ui
import { useEffect, useState, type FormEvent } from "react";
import { PasswordField } from "@/components/PasswordField";
import * as api from "../api";
import styles from "./SettingsPanel.module.css";

const LABEL = "Only pay people in my address book";

export function OnlyContactsSwitch() {
  const [on, setOn] = useState(false);
  const [askPassword, setAskPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(api.hasLocalData());
  const [error, setError] = useState("");

  useEffect(() => {
    if (!api.hasLocalData()) return;
    let active = true;
    api
      .getOnlyContacts()
      .then((saved) => active && setOn(saved))
      .catch((e: unknown) => active && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => active && setBusy(false));
    return () => {
      active = false;
    };
  }, []);

  async function run(save: () => Promise<unknown>, next: boolean) {
    setBusy(true);
    setError("");
    try {
      await save();
      setOn(next);
      setAskPassword(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  function turnOff(e: FormEvent) {
    e.preventDefault();
    void run(() => api.onlyContactsOff(password), false);
  }

  return (
    <>
      <div className={styles.row}>
        <span className={styles.rowText}>
          <span className={styles.rowLabel}>{LABEL}</span>
          <span className={styles.rowHelp}>Payments to any other address are refused. Turning this off needs your device password.</span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={LABEL}
          className={styles.switch}
          disabled={busy || !api.hasLocalData()}
          onClick={() => (on ? setAskPassword(true) : void run(api.onlyContactsOn, true))}
        >
          <span />
        </button>
      </div>
      {askPassword && (
        <form onSubmit={turnOff}>
          <PasswordField label="Device password" value={password} onChange={setPassword} autoFocus />
          <div className={styles.buttonRow}>
            <button type="submit" className={styles.primary} disabled={busy || password === ""}>
              Turn off
            </button>
            <button type="button" className={styles.secondary} onClick={() => setAskPassword(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </>
  );
}
