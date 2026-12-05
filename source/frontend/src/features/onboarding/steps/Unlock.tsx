import { Fragment, useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { PasswordField } from "@/components/PasswordField";
import { PinInput } from "@/components/PinInput";
import { LoadingOverlay } from "@/features/animations";
import type { WalletEntry, WalletView } from "@/lib/backend";
import { icons } from "@/lib/images";
import { useWalletUiStore } from "@/store/walletUiStore";

// Phone: the centred Mittens and title of the unlock design (the speech tip is the desktop's, not the phone's).
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);
// Phone: a card that opens below the fold scrolls into view (stable, so it runs once when the card mounts).
const revealOnPhone = PHONE ? (el: HTMLElement | null) => el?.scrollIntoView({ behavior: "smooth", block: "end" }) : undefined;
import { HOME_PATH } from "@/app/navigation";
import { isWrongPinError, recordWrongPinAttempt, resetPinAttempts } from "@/lib/pinLockout";
import { passwordCooldownRemainingMs, recordFailedPasswordAttempt, resetPasswordAttempts, usePasswordCooldown } from "@/lib/passwordCooldown";
import { createDevicePassword, eraseLocalData, firstRunStatus, unlockLocalData, unlockWallet, waitForPrivateAi } from "../api";
import { paths } from "../flows";
import { useOnboarding } from "../store";
import { Mascot } from "../layout/MascotPanel";
import { StepScreen } from "../layout/StepScreen";
import { errorText, useAction } from "../useAction";
import { isCompletePin } from "../validation";
import styles from "../onboarding.module.css";
import { COMPUTER } from "@/lib/phone";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * Returning user ("Welcome back"), in steps: (1) the device password opens local data (encrypted
 * storage) for this app session; (2) choose a wallet and enter its PIN (wallet.unlock); (3) choose
 * an account when the wallet has several. Step 1 is skipped when local data is already open. The home screen then opens on it; every other wallet on this
 * computer is listed there too, and switching to one asks for its PIN.
 *
 * Local data has to be open for sends and swaps: each one is saved to the transaction history
 * before it is broadcast. It stays open until the app closes, so the password is asked only when
 * it's locked (after each app start). Neither the password nor the PIN is kept after use.
 */
export function Unlock() {
  const navigate = useNavigate();
  const [wallets, setWallets] = useState<WalletEntry[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [pinFocusTick, setPinFocusTick] = useState(0);
  const [password, setPassword] = useState("");
  const [repeatPassword, setRepeatPassword] = useState("");
  const [hasDevicePassword, setHasDevicePassword] = useState(true);
  /** null until checked; true → ask for the device password too. */
  const [dataLocked, setDataLocked] = useState<boolean | null>(null);
  const [opened, setOpened] = useState<WalletView | null>(null);
  const [forgot, setForgot] = useState(false);
  const [eraseWord, setEraseWord] = useState("");
  /** The PIN was right: the loading screen covers the private AI's first attestation before the home screen opens. */
  const [connecting, setConnecting] = useState(false);
  const { busy, error, setError, run } = useAction();
  const cooldownSec = usePasswordCooldown();

  useEffect(() => {
    let active = true;
    firstRunStatus()
      .then((s) => {
        if (!active) return;
        if (!s.desktop) return setError("Open the PAWS desktop app to unlock a wallet. The browser preview cannot reach your wallets.");
        if (s.wallets.length === 0) return navigate(paths.welcome, { replace: true });
        setWallets(s.wallets);
        setHasDevicePassword(s.hasDevicePassword);
        setDataLocked(!s.storageUnlocked);
      })
      .catch((e: unknown) => active && setError(errorText(e)));
    return () => {
      active = false;
    };
  }, [navigate, setError]);

  const pickedEntry = wallets?.find((w) => w.name === picked);

  /** Hand the wallet's public info to the home screen and open it on the chosen account, once the private AI is ready. */
  async function openHome(w: WalletView, address: string) {
    setConnecting(true);
    await waitForPrivateAi();
    useWalletUiStore.getState().openWallet({ name: w.name, kind: w.kind, accounts: w.accounts, agent: w.agent }, address);
    navigate(HOME_PATH, { replace: true });
  }

  const canSubmit = Boolean(picked) && isCompletePin(pin);

  /** Step 1: open local data with the device password, then show the wallets. */
  async function openLocalData(e: FormEvent) {
    e.preventDefault();
    if (!password || (!hasDevicePassword && password !== repeatPassword)) return;
    if (hasDevicePassword && passwordCooldownRemainingMs() > 0) return;
    const ok = await run(async () => {
      if (hasDevicePassword) {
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
      }
      return true;
    });
    setPassword("");
    setRepeatPassword("");
    if (ok) setDataLocked(false);
  }

  /** Forgot password: the device profile is deleted, so the screen falls back to "set a new device password". */
  async function eraseData() {
    const ok = await run(async () => {
      await eraseLocalData();
      return true;
    });
    if (!ok) return;
    setEraseWord("");
    setForgot(false);
    setHasDevicePassword(false);
    setDataLocked(true);
    resetPasswordAttempts();
  }

  async function unlock(e: FormEvent) {
    e.preventDefault();
    if (!picked || !canSubmit) return;
    const w = await run(async () => {
      try {
        return await unlockWallet(picked, pin);
      } catch (err) {
        if (isWrongPinError(err)) {
          const res = await recordWrongPinAttempt(() => {
            setOpened(null);
            setDataLocked(true);
          });
          if (res.locked) throw new Error("Too many wrong PIN attempts. The app and database are locked — enter your device password.");
          throw new Error(`That PIN didn't work. ${res.remaining} ${res.remaining === 1 ? "attempt" : "attempts"} left before the app locks.`);
        }
        throw err;
      }
    });
    setPin(""); // never keep the PIN around, right or wrong
    if (!w) return;
    resetPinAttempts();
    const only = w.accounts[0];
    if (w.accounts.length === 1 && only) void openHome(w, only.address);
    else setOpened(w);
  }

  function pick(name: string) {
    setPicked(name);
    setPin("");
    setError(null);
    setPinFocusTick((n) => n + 1);
  }

  /** Forgot PIN: the import-with-recovery-phrase flow, which sets a new PIN. */
  function forgotPin() {
    const o = useOnboarding.getState();
    o.setFlow("import");
    o.setImportKind("mnemonic");
    navigate(paths.import.name);
  }

  if (connecting) return <LoadingOverlay open />;

  // Step 2: several accounts in this wallet → which one to open.
  if (opened) {
    return (
      <StepScreen className={styles.welcomeBack} backTitle="Welcome back" tip="You can switch accounts any time from the top of your home screen." title="Choose an account" onBack={() => setOpened(null)}>
        <p className={styles.muted}>
          {opened.name} has {opened.accounts.length} accounts. Pick the one to open first.
        </p>
        <ul className={styles.unlockList} aria-label={`${opened.name} accounts`}>
          {opened.accounts.map((a) => (
            <li key={a.address}>
              <button type="button" className={styles.unlockOption} onClick={() => void openHome(opened, a.address)}>
                <span className={styles.accountBadge}>{a.index + 1}</span>
                <span className={styles.unlockInfo}>
                  <strong>{a.name}</strong>
                  <span className={styles.mono}>{short(a.address)}</span>
                </span>
                <img src={icons.chevronRight} alt="" width={20} height={20} />
              </button>
            </li>
          ))}
        </ul>
      </StepScreen>
    );
  }

  // Step 1: device password (only while local data is locked).
  if (dataLocked !== false && !(error && dataLocked === null)) {
    return (
      <StepScreen className={styles.welcomeBack} tip={PHONE ? undefined : "Welcome back! Your device password opens your local data first."} title={PHONE ? undefined : "Welcome back!"}>
        {PHONE && (
          <div className={styles.unlockHero}>
            <Mascot size={200} />
            <h1 className={styles.unlockTitle}>Welcome back!</h1>
          </div>
        )}
        {(PHONE || !hasDevicePassword) && <p className={styles.muted}>{hasDevicePassword ? `Enter your device password to open your local data on this ${COMPUTER}.` : "Set a device password of at least 8 characters to protect your local data."}</p>}
        <form className={styles.stack} onSubmit={openLocalData}>
          {dataLocked === null ? (
            <p className={styles.muted}>Checking…</p>
          ) : (
            <div className={styles.pinCard}>
              <PasswordField small label={hasDevicePassword ? "Device password" : "New device password"} placeholder={PHONE ? "Your device password" : "Enter your device password"} value={password} onChange={setPassword} autoFocus invalid={Boolean(error)} leadingIcon={PHONE ? "lock" : undefined} />
              {!hasDevicePassword && <PasswordField small label="Repeat device password" value={repeatPassword} onChange={setRepeatPassword} />}
            </div>
          )}
          {PHONE && dataLocked !== null && (
            <p className={styles.unlockHelp}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" />
                <path d="M9 12l2 2 4-4" />
              </svg>
              Stored securely on this device
            </p>
          )}
          {error && <p className={styles.error}>{error}</p>}
          {hasDevicePassword && cooldownSec > 0 && (
            <p className={styles.error} role="status">
              Too many wrong attempts. Try again in {cooldownSec}s.
            </p>
          )}
          <button className={styles.primary} disabled={busy || dataLocked === null || (hasDevicePassword && cooldownSec > 0) || !password || (!hasDevicePassword && (password.length < 8 || password !== repeatPassword))}>
            {busy ? "Opening…" : hasDevicePassword && cooldownSec > 0 ? `Wait ${cooldownSec}s` : "Continue"}
          </button>
          {hasDevicePassword && (
            <>
              <button type="button" className={styles.textLink} aria-expanded={forgot} onClick={() => setForgot((f) => !f)}>
                Forgot password?
              </button>
              {forgot && (
                <div className={styles.forgotCard} role="alert" ref={revealOnPhone}>
                  <strong>You will lose your local data</strong>
                  <p>Resetting the device password erases your transaction history, scheduled payments, contacts and local preferences. Your wallets stay on this {COMPUTER} and still open with their PINs.</p>
                  <label className={styles.forgotConfirm}>
                    Type ERASE to confirm. This cannot be undone.
                    <input className={styles.textInput} value={eraseWord} onChange={(e) => setEraseWord(e.target.value)} autoComplete="off" spellCheck={false} />
                  </label>
                  <button type="button" className={styles.forgotErase} disabled={busy || eraseWord !== "ERASE"} onClick={() => void eraseData()}>
                    Erase local data and set a new password
                  </button>
                </div>
              )}
            </>
          )}
        </form>
      </StepScreen>
    );
  }

  // Step 2: wallet + PIN.
  return (
    <StepScreen className={styles.welcomeBack} tip={PHONE ? undefined : "Welcome back! Pick a wallet and I'll open it for you."} title={PHONE ? undefined : "Welcome back!"}>
      {PHONE && (
        <div className={styles.unlockHero}>
          <Mascot size={200} />
          <h1 className={styles.unlockTitle}>Welcome back!</h1>
        </div>
      )}
      <form className={styles.stack} onSubmit={unlock}>
        {!wallets && !error && <p className={styles.muted}>Looking for your wallets…</p>}

        {wallets && wallets.length > 0 && (
          <div className={styles.unlockList} role="radiogroup" aria-label="Wallets">
            {wallets.map((w) => {
              const selected = picked === w.name;
              return (
                <Fragment key={w.name}>
                  <button type="button" role="radio" aria-checked={selected} className={`${styles.unlockOption} ${selected ? styles.unlockSelected : ""}`} onClick={() => pick(w.name)}>
                    <span className={styles.walletAvatar} aria-hidden>
                      {w.name.charAt(0).toUpperCase()}
                    </span>
                    <span className={styles.unlockInfo}>
                      <strong>{w.name}</strong>
                    </span>
                  </button>
                  {selected && (
                    // The PIN drops down directly under the chosen wallet.
                    <div className={styles.pinDropdown}>
                      <PinInput label={`PIN for ${w.name}`} value={pin} onChange={setPin} autoFocus focusTrigger={pinFocusTick} invalid={Boolean(error)} />
                      {error && <p className={styles.error}>{error}</p>}
                      <button className={styles.primary} disabled={busy || !canSubmit}>
                        {busy ? "Opening…" : "Continue"}
                      </button>
                      <button type="button" className={styles.textLink} onClick={forgotPin}>
                        Forgot PIN?
                      </button>
                    </div>
                  )}
                </Fragment>
              );
            })}
          </div>
        )}
        {!pickedEntry && error && <p className={styles.error}>{error}</p>}

        <button type="button" className={styles.textLink} onClick={() => navigate(paths.add, { state: { from: paths.unlock } })}>
          Set up or import another wallet
        </button>
      </form>
    </StepScreen>
  );
}
