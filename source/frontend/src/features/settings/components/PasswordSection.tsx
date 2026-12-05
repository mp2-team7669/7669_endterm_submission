/**
 * Settings → Security and passwords (design round 2, image 4): Auto-lock, Change password (the device-password tools
 * below), the open wallet's recovery phrase (PhraseSection) and "Move assets to a new wallet" (coming soon).
 *
 * The device-password tools: the device password for the encrypted local data (SQLCipher, one database per
 * local ID). Create an ID or unlock, lock again, and change the password. Same behaviour as the old
 * temporary Settings screen, in the app's design. The password is never stored; the fields are
 * cleared after every attempt. Wallet unlock (PIN) is separate.
 */
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { localStorageAccess } from "@paws/core/platform/tauri";
import { passwordCooldownRemainingMs, recordFailedPasswordAttempt, resetPasswordAttempts, usePasswordCooldown } from "@/lib/passwordCooldown";
import { isTauri } from "@tauri-apps/api/core";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { useCurrentAccount } from "@/features/wallet";
import { AUTO_LOCK_OPTIONS, useSettingsStore } from "../store";
import { Fold, PHONE } from "./Fold";
import { PhraseSection } from "./PhraseSection";
import styles from "./SettingsPanel.module.css";

export function SecuritySection() {
  const autoLock = useSettingsStore((s) => s.autoLockMinutes);
  const set = useSettingsStore((s) => s.set);
  const { currentWallet } = useCurrentAccount();
  const [moveOpen, setMoveOpen] = useState(false);
  const accounts = currentWallet?.accounts.map((a) => a.name) ?? [];
  const covers = accounts.length > 1 ? `Covers ${accounts.slice(0, -1).join(", ")} and ${accounts.at(-1)}` : accounts.length === 1 ? `Covers ${accounts[0]}` : undefined;

  return (
    <div className={styles.sectionBody}>
      <label className={styles.row}>
        <span className={styles.rowLabel}>Auto-lock</span>
        <span className={styles.selectWrap}>
          <select value={autoLock} onChange={(e) => set({ autoLockMinutes: Number(e.target.value) })}>
            {AUTO_LOCK_OPTIONS.map((m) => (
              <option key={m} value={m}>
                {m} {m === 1 ? "minute" : "minutes"}
              </option>
            ))}
          </select>
          <Icon name="chevronDown" size={14} strokeWidth={2.4} />
        </span>
      </label>
      <OpenRow label="Change password">
        <PasswordSection />
      </OpenRow>
      {currentWallet && (
        <OpenRow label={`${currentWallet.kind === "privateKey" ? "Private key" : "Recovery phrase"} for ${currentWallet.name}`} help={covers}>
          <PhraseSection />
        </OpenRow>
      )}
      {/* TODO(product): moving every token to another of the user's wallets in one approval is not built yet. */}
      <button type="button" className={`${styles.row} ${styles.openRow}`} onClick={() => setMoveOpen(true)}>
        <span className={styles.rowLabel}>Move assets to a new wallet</span>
        <Icon name="chevronRight" size={18} strokeWidth={2.2} />
      </button>
      <Modal open={moveOpen} onClose={() => setMoveOpen(false)} title="Move assets to a new wallet" description="Coming soon: move every token from this wallet to another of your wallets in one approval." showClose />
    </div>
  );
}

/** A row that opens its tools underneath. */
function OpenRow({ label, help, children }: { label: string; help?: string | undefined; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={`${styles.row} ${styles.openRow}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={styles.rowText}>
          <span className={styles.rowLabel}>{label}</span>
          {help && <span className={styles.rowHelp}>{help}</span>}
        </span>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={18} strokeWidth={2.2} />
      </button>
      {open && children}
    </>
  );
}

function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return "Unable to access local data. Please try again.";
}

export function PasswordSection() {
  const desktopAvailable = isTauri();
  const [loginId, setLoginId] = useState<string | null>(null);
  const [id, setId] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(desktopAvailable);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!desktopAvailable) return;
    let active = true;
    localStorageAccess
      .status()
      .then((status) => {
        if (active) setLoginId(status.loginId);
      })
      .catch((reason: unknown) => {
        if (active) setError(errorMessage(reason));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [desktopAvailable]);

  function clearSecrets() {
    setPassword("");
    setNewPassword("");
    setConfirmation("");
  }
  const cooldownSec = usePasswordCooldown();

  function showPasswordError(event: FormEvent<HTMLInputElement>) {
    event.preventDefault(); // Show an inline message instead of the browser's tooltip.
    const input = event.currentTarget;
    setNotice("");
    setError(input.validity.tooShort ? `Use at least ${input.minLength} characters for your password.` : input.validity.valueMissing ? "Enter a password." : "Check the password field.");
  }

  async function run(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      const status = await localStorageAccess.status();
      setLoginId(status.loginId);
      if (status.unlocked) setCreating(false);
      setNotice(message);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      clearSecrets();
      setBusy(false);
    }
  }

  function authenticate(event: FormEvent) {
    event.preventDefault();
    if (creating && password !== confirmation) {
      setError("Passwords do not match.");
      return;
    }
    if (!creating && passwordCooldownRemainingMs() > 0) {
      setError(`Too many wrong password attempts. Try again in ${Math.ceil(passwordCooldownRemainingMs() / 1000)}s.`);
      return;
    }
    void run(async () => {
      if (creating) return localStorageAccess.create(id, password);
      try {
        const res = await localStorageAccess.unlock(id, password);
        resetPasswordAttempts();
        return res;
      } catch (err) {
        const cool = recordFailedPasswordAttempt();
        if (cool.cooldownMs > 0) throw new Error("Too many wrong password attempts. Wait 60 seconds before trying again.");
        throw err;
      }
    }, "Your local data is unlocked.");
  }

  function changePassword(event: FormEvent) {
    event.preventDefault();
    if (newPassword !== confirmation) {
      setError("Passwords do not match.");
      return;
    }
    if (passwordCooldownRemainingMs() > 0) {
      setError(`Too many wrong password attempts. Try again in ${Math.ceil(passwordCooldownRemainingMs() / 1000)}s.`);
      return;
    }
    void run(async () => {
      try {
        const res = await localStorageAccess.changePassword(password, newPassword);
        resetPasswordAttempts();
        return res;
      } catch (err) {
        const cool = recordFailedPasswordAttempt();
        if (cool.cooldownMs > 0) throw new Error("Too many wrong password attempts. Wait 60 seconds before trying again.");
        throw err;
      }
    }, "Password changed.");
  }

  const intro = (
    <p className={styles.help}>
      Your local data (contacts, preferences, history) is encrypted on this device with this password. It is never saved, and there is no reset, so keep it safe. Your wallet PIN is separate.
    </p>
  );

  if (!desktopAvailable) {
    return (
      <div className={styles.sectionBody}>
        {intro}
        <p className={styles.notice} role="status">
          Open the PAWS desktop app to create an ID or unlock your local data. The browser preview can't reach the encrypted database on your device.
        </p>
      </div>
    );
  }

  return (
    <div className={styles.sectionBody}>
      {intro}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {cooldownSec > 0 && (
        <p className={styles.error} role="status">
          Too many wrong password attempts. Try again in {cooldownSec}s.
        </p>
      )}
      {notice && (
        <p className={styles.success} role="status">
          {notice}
        </p>
      )}

      {loginId === null ? (
        <form className={styles.card} onSubmit={authenticate}>
          <h3 className={styles.cardTitle}>{creating ? "Create a local ID" : "Unlock local data"}</h3>
          <fieldset disabled={busy} className={styles.fieldset}>
            <label className={styles.field}>
              <span>Local ID</span>
              <input name="id" autoComplete="username" value={id} required maxLength={64} pattern="[a-z0-9_-]+" onChange={(e) => setId(e.target.value)} />
              <span className={styles.fieldHelp}>Lowercase letters, numbers, hyphens or underscores. Avoid your real name or email.</span>
            </label>
            <label className={styles.field}>
              <span>Password</span>
              <input
                name="password"
                type="password"
                value={password}
                required
                autoComplete="off"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                minLength={creating ? 8 : undefined}
                maxLength={1024}
                aria-describedby={creating ? "create-password-help" : undefined}
                onInvalid={showPasswordError}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {creating && (
              <label className={styles.field}>
                <span>Confirm password</span>
                <input
                  name="confirmation"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  value={confirmation}
                  required
                  minLength={8}
                  maxLength={1024}
                  aria-describedby="create-password-help"
                  onInvalid={showPasswordError}
                  onChange={(e) => setConfirmation(e.target.value)}
                />
                <span className={styles.fieldHelp} id="create-password-help">
                  At least 8 characters, the same in both fields.
                </span>
              </label>
            )}
            <div className={styles.buttonRow}>
              <button type="submit" className={styles.primary}>
                {busy ? "Please wait…" : creating ? "Create and unlock" : "Unlock"}
              </button>
              <button
                type="button"
                className={styles.secondary}
                onClick={() => {
                  setCreating(!creating);
                  clearSecrets();
                  setError("");
                  setNotice("");
                }}
              >
                {creating ? "Use an existing ID" : "Create a local ID"}
              </button>
            </div>
          </fieldset>
        </form>
      ) : (
        <>
          <div className={styles.row}>
            <span className={styles.rowText}>
              <span className={styles.rowLabel}>Unlocked as {loginId}</span>
              <span className={styles.rowHelp}>Lock it when you step away.</span>
            </span>
            <button type="button" className={styles.secondary} disabled={busy} onClick={() => void run(() => localStorageAccess.lock(), "Your local data is locked.")}>
              Lock local data
            </button>
          </div>
          <Fold summary="Change password">
            <form className={styles.card} onSubmit={changePassword}>
              {!PHONE && <h3 className={styles.cardTitle}>Change password</h3>}
              <fieldset disabled={busy} className={styles.fieldset}>
                <label className={styles.field}>
                  <span>Current password</span>
                  <input type="password" autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="off" value={password} onInvalid={showPasswordError} required maxLength={1024} onChange={(e) => setPassword(e.target.value)} />
                </label>
                <label className={styles.field}>
                  <span>New password</span>
                  <input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="off"
                    value={newPassword}
                    aria-describedby="change-password-help"
                    onInvalid={showPasswordError}
                    required
                    minLength={8}
                    maxLength={1024}
                    onChange={(e) => setNewPassword(e.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  <span>Confirm new password</span>
                  <input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="off"
                    value={confirmation}
                    aria-describedby="change-password-help"
                    onInvalid={showPasswordError}
                    required
                    minLength={8}
                    maxLength={1024}
                    onChange={(e) => setConfirmation(e.target.value)}
                  />
                  <span className={styles.fieldHelp} id="change-password-help">
                    At least 8 characters, the same in both new-password fields.
                  </span>
                </label>
                <div className={styles.buttonRow}>
                  <button type="submit" className={styles.primary}>
                    {busy ? "Please wait…" : "Change password"}
                  </button>
                </div>
              </fieldset>
            </form>
          </Fold>
        </>
      )}
    </div>
  );
}
