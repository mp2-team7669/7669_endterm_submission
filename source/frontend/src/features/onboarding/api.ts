/**
 * Everything onboarding asks of the backend, typed, in one file. Screens never call `call()` directly.
 * Uses the Rust wallet commands exposed through the desktop bridge.
 */
import { isTauri } from "@tauri-apps/api/core";
import { createTauriPlatform, localStorageAccess } from "@paws/core/platform/tauri";
import { call, native, type WalletEntry, type WalletView } from "@/lib/backend";
import { prepareAtUnlock, readyAtUnlock } from "@/lib/llmChoice";
import type { OnboardingPrefs } from "./store";
import { errorText } from "./useAction";

// ---------------------------------------------------------------- first run

export interface FirstRunStatus {
  desktop: boolean;
  /** An encrypted local-data profile exists (device password already set). */
  hasDevicePassword: boolean;
  storageUnlocked: boolean;
  wallets: WalletEntry[];
}

export async function firstRunStatus(): Promise<FirstRunStatus> {
  if (!isTauri()) return { desktop: false, hasDevicePassword: false, storageUnlocked: false, wallets: [] };
  const [storage, wallets] = await Promise.all([localStorageAccess.status(), call<WalletEntry[]>("wallet.list")]);
  return { desktop: true, hasDevicePassword: storage.deviceProfileExists || storage.loginId !== null, storageUnlocked: storage.unlocked, wallets };
}

// ---------------------------------------------------------------- device password (local encrypted data)

/**
 * The storage profile needs an ID, but the design asks only for a password.
 * DECISION PENDING: one fixed profile per device for now; change if multiple profiles are wanted.
 */
export const DEVICE_LOGIN_ID = "device";

/**
 * Creates the device profile, or unlocks it when it already exists (e.g. onboarding was restarted).
 * Resolves "created" | "unlocked"; rejects with the storage layer's message (wrong password, too short…).
 */
export async function createDevicePassword(password: string): Promise<"created" | "unlocked"> {
  if ((await localStorageAccess.status()).unlocked) return "unlocked"; // a profile is already open in this session
  try {
    await localStorageAccess.create(DEVICE_LOGIN_ID, password);
    rememberProfile(DEVICE_LOGIN_ID);
    return "created";
  } catch (e) {
    if (!/already exists/i.test(errorText(e))) throw e;
    await localStorageAccess.unlock(DEVICE_LOGIN_ID, password);
    rememberProfile(DEVICE_LOGIN_ID);
    return "unlocked";
  }
}

// ---------------------------------------------------------------- local data (returning user)

/** Which profile was unlocked last on this computer. Only its name (an ID, not a secret) is kept. */
const LAST_PROFILE_KEY = "paws.localData.profile";

function rememberProfile(id: string) {
  try {
    localStorage.setItem(LAST_PROFILE_KEY, id);
  } catch {
    // storage unavailable: the next unlock just tries the device profile
  }
}

function rememberedProfile(): string | null {
  try {
    return localStorage.getItem(LAST_PROFILE_KEY);
  } catch {
    return null;
  }
}

/** Local data is open for this app session (always true in the browser preview, which has none). */
export async function localDataUnlocked(): Promise<boolean> {
  if (!isTauri()) return true;
  return (await localStorageAccess.status()).unlocked;
}

/**
 * Forgot password: erases the device profile (history, schedules, contacts, local preferences) so a new
 * device password can be set. Irreversible; Rust refuses anything but the word ERASE. Wallets keep their PINs.
 */
export async function eraseLocalData(): Promise<void> {
  await native("erase_local_data", { confirm: "ERASE" });
}

/**
 * Opens local data with the device password (Welcome back). Stays open until the app closes, so
 * sends and swaps can save to the transaction history. Tries the profile unlocked last time, then
 * the device profile onboarding creates. Rejects with a short message on a wrong password.
 */
export async function unlockLocalData(password: string): Promise<void> {
  // Already open (a webview reload in dev, or the password screen shown again while Rust kept it open): still open the
  // private AI connection, as a fresh unlock would.
  if (await localDataUnlocked()) {
    prepareAtUnlock();
    return;
  }
  const ids = [...new Set([rememberedProfile(), DEVICE_LOGIN_ID].filter((x): x is string => Boolean(x)))];
  let last: unknown = null;
  for (const id of ids) {
    try {
      await localStorageAccess.unlock(id, password);
      rememberProfile(id);
      prepareAtUnlock();
      return;
    } catch (e) {
      last = e;
    }
  }
  const msg = errorText(last);
  throw new Error(/password|decrypt|unwrap|key|authenticat/i.test(msg) ? "That device password didn't work." : msg);
}

// ---------------------------------------------------------------- preferences

const storage = () => createTauriPlatform().storage;

/** Saved once local data is unlocked (after the device password step). */
export async function savePrefs(prefs: OnboardingPrefs): Promise<void> {
  await storage().set("onboarding.prefs", { ...prefs, acceptedAt: Date.now() });
}

export async function markPhraseVerified(walletName: string, verified: boolean): Promise<void> {
  await storage().set(`wallet.${walletName}.phraseVerified`, verified);
}

// ---------------------------------------------------------------- create

/** `wallet.create`: makes a new 12-word wallet locked with the PIN; the backend keeps it unlocked. */
export const createWallet = (name: string, pin: string) => call<WalletView>("wallet.create", { name, passphrase: pin });

/** `wallet.showPhrase`: the recovery phrase as words, after re-checking the PIN. */
export async function revealPhrase(name: string, pin: string): Promise<string[]> {
  const secret = await call<{ kind: string; value: string }>("wallet.showPhrase", { name, passphrase: pin });
  return secret.value.trim().split(/\s+/);
}

// ---------------------------------------------------------------- import

export const importWallet = (name: string, pin: string, kind: "mnemonic" | "privateKey", secret: string) =>
  call<WalletView>("wallet.import", { name, passphrase: pin, [kind]: secret });

export const balances = (address: string) => call<{ symbol: string; balance: string | null }[]>("balances", { address });

// ---------------------------------------------------------------- returning user (unlock)

/** Wallet names on this computer (no PIN needed), with whether the backend already holds them unlocked. */
export const listWallets = () => call<WalletEntry[]>("wallet.list");

/** `wallet.unlock`: checks the PIN; the backend keeps the wallet unlocked (10 min idle) and returns its accounts. */
export const unlockWallet = (name: string, pin: string) => call<WalletView>("wallet.unlock", { name, passphrase: pin });

/** After the PIN: wait (capped) until the private AI is attested, so chat is ready when the home screen opens. */
export const waitForPrivateAi = (): Promise<boolean> => readyAtUnlock();

/** Accounts of a wallet the backend already holds unlocked (no PIN needed). */
export const walletAccounts = (name: string) => call<WalletView>("wallet.accounts", { name });
