/**
 * Everything the wallet screens ask of the backend, typed, in one file. Components never call
 * `call()` directly. Only methods backend/server/bridge.ts already has.
 *
 * Wallet methods that change a wallet (add / rename account) need the wallet to be unlocked in the
 * bridge (its PIN entered in the last 10 idle minutes); otherwise they fail with "… is locked".
 */
import { isTauri } from "@tauri-apps/api/core";
import { call, native, type WalletView } from "@/lib/backend";

/** Real backend available (desktop app). False in the browser preview, which uses the mock wallets. */
export const hasBackend = () => isTauri();

/** Checks the PIN and (re)opens the wallet in the bridge for 10 idle minutes. */
export const unlockWallet = (walletId: string, pin: string) => call<WalletView>("wallet.unlock", { name: walletId, passphrase: pin });

/** Derives the wallet's next account (recovery-phrase wallets only). */
export const addAccount = (walletId: string, label: string) => call<WalletView>("wallet.addAccount", { name: walletId, label });

/** Renames one account; `index` is the backend's account index. */
export const renameAccount = (walletId: string, index: number, label: string) => call<WalletView>("wallet.renameAccount", { name: walletId, index, label });

/** Removes a derived account (`index >= 1`) from the wallet's record. */
export const removeAccount = (walletId: string, index: number) => call<WalletView>("wallet.removeAccount", { name: walletId, index });

/** Deletes a wallet's key and metadata files from this device. */
export const deleteWallet = (walletId: string) => native<void>("delete_wallet", { walletId });

/** The bridge refused because the wallet's PIN hasn't been entered recently. */
export function isLockedError(e: unknown): boolean {
  return /is locked/i.test(errorMessage(e));
}

/** Tauri and the bridge reject with Error, plain objects or strings. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}
