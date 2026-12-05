import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { PasswordField, PasswordStrength } from "@/components/PasswordField";
import { createDevicePassword, firstRunStatus, savePrefs, unlockLocalData } from "../api";
import { paths } from "../flows";
import { useOnboarding } from "../store";
import { devicePasswordOk, devicePasswordRules } from "../validation";
import { StepScreen } from "../layout/StepScreen";
import { errorText, useAction } from "../useAction";
import { passwordCooldownRemainingMs, recordFailedPasswordAttempt, resetPasswordAttempts, usePasswordCooldown } from "@/lib/passwordCooldown";
import styles from "../onboarding.module.css";
import { COMPUTER } from "@/lib/phone";

/** Opens an existing device profile or creates one for first-time use. */
export function DevicePassword() {
  const navigate = useNavigate();
  const prefs = useOnboarding((s) => s.prefs);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [existing, setExisting] = useState<boolean | null>(null);
  const { busy, error, setError, run } = useAction();
  const cooldownSec = usePasswordCooldown();

  useEffect(() => {
    void firstRunStatus()
      .then((s) => {
        if (!s.desktop) setError("Open the PAWS desktop app to set a device password. The browser preview cannot reach local storage.");
        else if (s.storageUnlocked) navigate(paths.start, { replace: true });
        else setExisting(s.hasDevicePassword);
      })
      .catch((e: unknown) => setError(errorText(e)));
  }, [navigate, setError]);

  const mismatch = confirm.length > 0 && confirm !== password;
  const canSubmit = existing === true ? Boolean(password) : existing === false && devicePasswordOk(password) && password === confirm;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    if (existing && passwordCooldownRemainingMs() > 0) return;
    const ok = await run(async () => {
      if (existing) {
        try {
          await unlockLocalData(password);
          resetPasswordAttempts();
        } catch (err) {
          const res = recordFailedPasswordAttempt();
          if (res.cooldownMs > 0) {
            throw new Error("Too many wrong password attempts. Wait 60 seconds before trying again.");
          }
          throw err;
        }
      } else {
        await createDevicePassword(password);
        // Preferences must never block onboarding.
        await savePrefs(prefs).catch((e: unknown) => console.warn("Couldn't save onboarding preferences", e));
      }
      return true;
    });
    setPassword("");
    setConfirm("");
    if (ok) navigate(paths.start, { replace: true });
  }

  return (
    <StepScreen flow="start" tip={`This password unlocks PAWS on this ${COMPUTER}. It works for all your wallets.`} title={existing ? "Unlock local data" : "Set a device password"} onBack={() => navigate(paths.welcome)}>
      <form className={styles.stack} onSubmit={submit}>
        {existing === null && !error && <p className={styles.muted}>Checking…</p>}
        {existing !== null && <PasswordField label={existing ? "Device password" : "Password"} placeholder={existing ? "Your device password" : "Enter password..."} value={password} onChange={setPassword} autoFocus />}
        {existing === false && <>
          <PasswordStrength password={password} rules={devicePasswordRules} />
          <PasswordField label="Confirm password" placeholder="Confirm password" value={confirm} onChange={setConfirm} invalid={mismatch} />
          {mismatch && <p className={styles.error}>Passwords do not match.</p>}
        </>}
        {error && <p className={styles.error}>{error}</p>}
        {existing && cooldownSec > 0 && (
          <p className={styles.error} role="status">
            Too many wrong attempts. Try again in {cooldownSec}s.
          </p>
        )}
        <button className={styles.primary} disabled={busy || !canSubmit || (Boolean(existing) && cooldownSec > 0)}>
          {busy ? (existing ? "Unlocking…" : "Setting up…") : existing && cooldownSec > 0 ? `Wait ${cooldownSec}s` : "Continue"}
        </button>
      </form>
    </StepScreen>
  );
}
