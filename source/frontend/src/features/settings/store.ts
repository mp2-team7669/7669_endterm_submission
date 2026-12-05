import { create } from "zustand";

export type Theme = "light" | "dark" | "system";

interface SettingsState {
  theme: Theme;
  language: string;
  currency: string;
  /** Show one account's address on the Home screen. */
  showDefaultAddress: boolean;
  /** Address of that account; null = the first account. */
  defaultAddress: string | null;
  askBeforeEveryPayment: boolean;
  notifications: boolean;
  /** Minutes with no mouse or keyboard before the app locks (Settings → Security and passwords → Auto-lock). */
  autoLockMinutes: number;
  set: (patch: Partial<Omit<SettingsState, "set">>) => void;
}

/**
 * Settings screen values, kept in memory. Currency and the default account are loaded from and saved
 * to the `preferences` table by the Settings screen (api.ts); theme and the auto-lock minutes are kept in localStorage.
 * TODO(storage-owner): language in the `preferences` table (Rust doesn't accept that key yet); the
 * agent-permission switches belong to the transfer policy.
 */
const THEME_STORAGE_KEY = "paws.theme";
const AUTO_LOCK_STORAGE_KEY = "paws.autoLockMinutes";
export const AUTO_LOCK_OPTIONS = [1, 5, 10, 15, 30] as const;

function readStoredTheme(): Theme {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(THEME_STORAGE_KEY) : null;
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // ignore storage errors
  }
  return "light";
}

/** Auto-lock minutes from localStorage (a non-secret display preference, like the theme); 10 = the wallet's own PIN session. */
function readStoredAutoLock(): number {
  try {
    const v = Number(typeof localStorage !== "undefined" ? localStorage.getItem(AUTO_LOCK_STORAGE_KEY) : null);
    if ((AUTO_LOCK_OPTIONS as readonly number[]).includes(v)) return v;
  } catch {
    // ignore storage errors
  }
  return 10;
}

export const useSettingsStore = create<SettingsState>()((set) => ({
  theme: readStoredTheme(),
  language: "English",
  currency: "USD",
  showDefaultAddress: false,
  defaultAddress: null,
  askBeforeEveryPayment: true,
  notifications: true,
  autoLockMinutes: readStoredAutoLock(),
  set: (patch) => {
    if (patch.theme !== undefined) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, patch.theme);
      } catch {
        // ignore storage errors
      }
    }
    if (patch.autoLockMinutes !== undefined) {
      try {
        localStorage.setItem(AUTO_LOCK_STORAGE_KEY, String(patch.autoLockMinutes));
      } catch {
        // ignore storage errors
      }
    }
    set(patch);
  },
}));

/** Mittens' starter prompts on this screen (Figma). */
export const settingsPrompts = ["How can I update my password?", "How do I manage agent permissions?", "How do I change notification settings?", "Which AI model is currently active?", "How do I enable safety warnings?", "Where are my privacy settings?"];
