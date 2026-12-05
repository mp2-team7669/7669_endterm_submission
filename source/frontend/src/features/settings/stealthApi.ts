/**
 * Stealth addresses (ERC-5564) as the Settings screen uses them: Rust's `stealth.*` commands through the
 * bridge (frontend/src-tauri/src/commands/stealth.rs). Rust holds the keys and checks every call; the
 * PIN signs one registry call or one sweep and is never kept.
 */
import { call } from "@/lib/backend";
import { walletApi } from "@/features/wallet";

export interface StealthMeta {
  /** `st:eth:0x…`: what a sender needs to pay this wallet privately. */
  meta: string;
  main: string;
  /** This wallet's meta-address is in the ERC-6538 registry under its main account. */
  registered: boolean;
  /** The registry holds a different meta-address for main. */
  registeredOther: boolean;
}

export interface StealthFound {
  address: string;
  block: number;
  txHash: string;
  balanceWei: string;
  spent: boolean;
}

export interface StealthScan {
  from: number;
  to: number;
  head: number;
  found: number;
  /** Reached the latest block; false means scan again to go further. */
  done: boolean;
}

export const stealthMeta = (wallet: string) => call<StealthMeta>("stealth.meta", { wallet });
export const stealthScan = (wallet: string) => call<StealthScan>("stealth.scan", { wallet });
export const stealthList = (wallet: string) => call<{ found: StealthFound[] }>("stealth.list", { wallet });

async function withPin<T>(method: "stealth.register" | "stealth.sweep", params: Record<string, unknown>, pin: string): Promise<T> {
  try {
    return await call<T>(method, { ...params, pin });
  } catch (e) {
    const msg = walletApi.errorMessage(e);
    throw new Error(/wrong pin/i.test(msg) ? "That PIN didn't work. Try again." : msg);
  }
}

/** Publishes the meta-address under main (ties it to main publicly; payments stay unlinked). */
export const registerStealth = (wallet: string, pin: string, allowHighGas = false) =>
  withPin<{ hash?: string; status?: string }>("stealth.register", { wallet, allowHighGas }, pin);

/** Moves one found address's whole balance to `to`. `linkOk` is required when `to` is one of your own accounts. */
export const sweepStealth = (wallet: string, address: string, to: string, linkOk: boolean, pin: string) =>
  withPin<{ hash: string; status: string; valueWei: string }>("stealth.sweep", { wallet, address, to, linkOk }, pin);

/** Wei as ETH text, at most 6 decimals, trailing zeros dropped. */
export function ethFromWei(wei: string): string {
  const n = BigInt(wei);
  const whole = n / 10n ** 18n;
  const frac = (n % 10n ** 18n).toString().padStart(18, "0").slice(0, 6).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
