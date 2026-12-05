/**
 * The per-transaction spending limit in the app (step 4 of the chat-settings plan, 2026-11-29).
 *
 * Rust owns the limit: a per-wallet policy signed with the wallet's key and enforced at signing (sends,
 * batches, schedules). The agent's own checks read `cfg.policy.maxValueEth` from the global security
 * config; withWalletLimit makes them use the sending wallet's signed limit instead, but only when that
 * wallet has a limit of its own. A wallet on the default, or one whose limit can't be read, keeps the
 * global config, so nothing changes for it.
 *
 * From chat ("set my spending limit to 0.02 ETH") the agent only proposes a card (`limit_pending`). The
 * UI asks for the PIN and calls Rust wallet_policy_set itself: the PIN never reaches this worker or a model.
 */
import { formatEther } from "viem";
import type { Platform } from "../../platform/types";
import type { SecurityConfig } from "../../security/switches";
import type { LimitRequest } from "../prefs/spendingLimit";

const WEI = /^[1-9]\d{0,77}$/u;

/** The wallet's own signed limit in ETH, or null (no wallet, no limit of its own, unreadable, older host). */
export async function walletLimitEth(platform: Platform, wallet: string | null | undefined): Promise<string | null> {
  if (!wallet || !platform.wallet.policy) return null;
  try {
    const p = await platform.wallet.policy(wallet);
    return !p.isDefault && WEI.test(p.maxPerTxWei) ? formatEther(BigInt(p.maxPerTxWei)) : null;
  } catch {
    return null;
  }
}

/** The config with the wallet's own limit as maxValueEth; unchanged when there is none. */
export const withWalletLimit = (cfg: SecurityConfig, limitEth: string | null): SecurityConfig =>
  limitEth === null ? cfg : { ...cfg, policy: { ...cfg.policy, maxValueEth: limitEth } };

/** A limit change waiting for the user's PIN on its card. Amounts as ETH text, `toWei` as Rust takes it. */
export interface LimitChange {
  wallet: string;
  fromEth: string;
  toEth: string;
  toWei: string;
  /** More than 10× the current limit: the card warns more strongly. */
  bigRaise: boolean;
}

export const limitLines = {
  card: "Changing your spending limit needs your PIN: enter it on the card. Nothing changes until then.",
  same: (eth: string) => `Your spending limit is already ${eth} ETH per transaction.`,
  period: "PAWS has a limit per transaction, not per day or month. Say e.g. 'set my spending limit to 0.02 ETH'.",
  unit: "I can set the spending limit in ETH, e.g. 'set my spending limit to 0.02 ETH'.",
  zero: "The spending limit has to be more than 0 ETH.",
  noWallet: "Choose a wallet first, then ask again.",
  readFailed: "I couldn't read your spending limit right now, so nothing changed.",
  current: (eth: string, wallet: string | null) =>
    `Your spending limit${wallet ? ` for ${wallet}` : ""}: sends above ${eth} ETH per transaction are blocked. To change it, say e.g. 'set my spending limit to 0.02 ETH'.`,
};

/** The reply to a spending-limit request, and the card to show if there is one. Never throws; saves nothing. */
export async function limitRequest(platform: Platform, req: LimitRequest, wallet: string | null): Promise<{ line: string; card: LimitChange | null }> {
  if (req.kind !== "set") return { line: limitLines[req.kind], card: null };
  if (!wallet) return { line: limitLines.noWallet, card: null };
  let current: bigint;
  try {
    const p = await platform.wallet.policy!(wallet);
    if (!WEI.test(p.maxPerTxWei)) throw new Error("bad limit");
    current = BigInt(p.maxPerTxWei);
  } catch {
    return { line: limitLines.readFailed, card: null };
  }
  if (current === req.wei) return { line: limitLines.same(formatEther(current)), card: null };
  return {
    line: limitLines.card,
    card: { wallet, fromEth: formatEther(current), toEth: formatEther(req.wei), toWei: req.wei.toString(), bigRaise: req.wei > current * 10n },
  };
}
