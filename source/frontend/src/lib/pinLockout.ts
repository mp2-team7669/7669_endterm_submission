import { isTauri } from "@tauri-apps/api/core";
import { localStorageAccess } from "@paws/core/platform/tauri";
import { call, type WalletEntry } from "@/lib/backend";
import { useWalletUiStore } from "@/store/walletUiStore";

export const MAX_PIN_ATTEMPTS = 3;

let wrongAttempts = 0;

export function isWrongPinError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /wrong pin|pin didn't work|passphrase|decrypt/i.test(msg);
}

export function resetPinAttempts(): void {
  wrongAttempts = 0;
}

export function getWrongPinAttempts(): number {
  return wrongAttempts;
}

/**
 * Locks every unlocked wallet, locks the encrypted SQLite database (`lock_storage`),
 * clears in-memory wallet & chat state, and navigates to the password/unlock page.
 */
export async function lockAppAndDatabase(onLocked?: () => void): Promise<void> {
  wrongAttempts = 0;
  if (isTauri()) {
    try {
      const list = await call<WalletEntry[]>("wallet.list").catch(() => []);
      await Promise.all(
        list
          .filter((w) => w.unlocked)
          .map((w) => call("wallet.lock", { name: w.name }).catch(() => {})),
      );
    } catch {
      // continue locking storage even if wallet.list fails
    }
    await localStorageAccess.lock().catch(() => {});
  }
  useWalletUiStore.getState().lockAll();
  // The phone build has no chat (or agent worker), so the import is left out of its bundle.
  if (!import.meta.env.VITE_PAWS_PHONE) {
    await import("@/features/chat")
      .then(({ useChatStore }) => useChatStore.getState().reset())
      .catch(() => {});
  }
  if (onLocked) {
    onLocked();
  } else if (typeof window !== "undefined") {
    window.location.hash = "#/onboarding/unlock";
  }
}

/**
 * Records a failed PIN attempt. After `MAX_PIN_ATTEMPTS` (3) wrong PINs, locks the app and
 * database and routes back to the password page.
 */
export async function recordWrongPinAttempt(onLocked?: () => void): Promise<{ locked: boolean; remaining: number }> {
  wrongAttempts += 1;
  if (wrongAttempts >= MAX_PIN_ATTEMPTS) {
    await lockAppAndDatabase(onLocked);
    return { locked: true, remaining: 0 };
  }
  return { locked: false, remaining: MAX_PIN_ATTEMPTS - wrongAttempts };
}
