import type { PasswordRule } from "@/components/PasswordField";
import { PIN_LENGTH } from "@/components/PinInput";

/** Mirrors validateWalletName in the Rust wallet store. Spaces are not allowed there (yet). */
const WALLET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export function walletNameError(name: string): string | null {
  if (!name) return "Give your wallet a name.";
  if (!WALLET_NAME_RE.test(name)) return "Use 1–64 letters, digits, '-', '_' or '.' (no spaces).";
  return null;
}

export const isCompletePin = (pin: string) => new RegExp(`^[0-9]{${PIN_LENGTH}}$`).test(pin);

/** validate_password in src-tauri/src/storage.rs rejects anything shorter. */
export const DEVICE_PASSWORD_MIN = 8;

export const devicePasswordRules: PasswordRule[] = [
  { label: `${DEVICE_PASSWORD_MIN}+ characters`, test: (p) => p.length >= DEVICE_PASSWORD_MIN },
  { label: "A capital letter", test: (p) => /[A-Z]/.test(p) },
  { label: "A number", test: (p) => /[0-9]/.test(p) },
  { label: "A symbol", test: (p) => /[^A-Za-z0-9]/.test(p) },
];

/** Only the length is required; the other rules are guidance shown by the strength meter. */
export const devicePasswordOk = (p: string) => p.length >= DEVICE_PASSWORD_MIN;

/** Splits a pasted or typed recovery phrase into lowercase words. */
export const splitWords = (text: string) => text.trim().toLowerCase().split(/\s+/).filter(Boolean);

export const RECOVERY_WORD_COUNTS = [12, 24] as const;

export function phraseError(words: string[]): string | null {
  if (!RECOVERY_WORD_COUNTS.includes(words.length as 12 | 24)) return `Enter 12 or 24 words (you have ${words.length}).`;
  return null; // the backend checks the word list and checksum
}

export function privateKeyError(key: string): string | null {
  const hex = key.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return "A private key is 64 hex characters (0x optional).";
  return null;
}
