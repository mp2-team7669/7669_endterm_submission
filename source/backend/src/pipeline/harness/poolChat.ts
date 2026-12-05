// @pipeline decider
import { formatEther, parseEther } from "viem";
import type { Platform } from "../../platform/types";
import type { HarnessAudit, HarnessResponse } from "../../schemas/harness";
import { shortAddress } from "./prechecks/recipient";

export type PoolChatAction =
  | { kind: "read_status"; asksApproval: boolean; asksConfirm: boolean }
  | { kind: "deposit_draft"; amountEth: string | null; addressHint: string | null }
  | { kind: "withdraw_draft"; amountEth: string | null; txHashHint: string | null };

const DEPOSIT_RE =
  /\b(?:deposit|move|put|fund)\b.*\b(?:stealth(?:\s+address)?|privacy\s+pool|pool)\b|\b(?:privacy\s+pool|pool)\b.*\bdeposit\b/i;

const WITHDRAW_RE =
  /\b(?:withdraw|pull|take\s+out|exit)\b.*\b(?:privacy\s+pool|pool)\b|\b(?:privacy\s+pool|pool)\b.*\bwithdraw\b/i;

const READ_STATUS_RE =
  /\b(?:is|did|has|what(?:'s|\s+is)|check|status)\b.*\b(?:deposit|withdrawal|withdraw|pool|asp)\b.*\b(?:approved|confirm(?:ed)?|pending|ready|status|reconcil(?:e|ed)|finalized|settled)\b|\b(?:privacy\s+pool|asp)\s+status\b/i;

const ETH_AMOUNT_RE = /\b(\d+(?:\.\d+)?)\s*(?:eth|ether)\b/i;
const ADDRESS_RE = /\b(0x[a-fA-F0-9]{40})\b/;
const TX_HASH_RE = /\b(0x[a-fA-F0-9]{64})\b/;

export function classifyPoolChat(rawText: string): PoolChatAction | null {
  const text = rawText.trim();
  if (!text) return null;

  if (READ_STATUS_RE.test(text)) {
    return {
      kind: "read_status",
      asksApproval: /\b(?:approv(?:e|ed)|asp|ready|inclusion)\b/i.test(text),
      asksConfirm: /\b(?:confirm(?:ed)?|withdraw(?:al)?|settled|finalized|reconcil(?:e|ed)|status)\b/i.test(text),
    };
  }

  if (DEPOSIT_RE.test(text) && /\bstealth\b|\bprivacy\s+pool\b/i.test(text)) {
    const amtMatch = text.match(ETH_AMOUNT_RE);
    const addrMatch = text.match(ADDRESS_RE);
    return {
      kind: "deposit_draft",
      amountEth: amtMatch?.[1] ?? null,
      addressHint: addrMatch?.[1]?.toLowerCase() ?? null,
    };
  }

  if (WITHDRAW_RE.test(text)) {
    const amtMatch = text.match(ETH_AMOUNT_RE);
    const txMatch = text.match(TX_HASH_RE);
    return {
      kind: "withdraw_draft",
      amountEth: amtMatch?.[1] ?? null,
      txHashHint: txMatch?.[1] ?? null,
    };
  }

  return null;
}

export async function handlePoolChat(params: {
  rawText: string;
  wallet: string;
  platform: Platform;
  sessionId: string;
  messageId: string;
  audit: (step: HarnessAudit["step"], rule: string) => HarnessAudit;
}): Promise<HarnessResponse | null> {
  const action = classifyPoolChat(params.rawText);
  if (!action) return null;

  const { platform, wallet, sessionId, messageId, audit } = params;

  if (action.kind === "read_status") {
    if (!platform.pool) {
      return {
        kind: "answer",
        source: "fast_path",
        reminder: null,
        sessionId,
        messageId,
        text: "Privacy Pool status isn't available here (open and unlock the desktop wallet first).",
        warnings: [],
        audit: audit("5_prechecks", "pool.unavailable"),
      };
    }

    const [pending, reconcile, withdrawalState] = await Promise.all([
      platform.pool.pending(wallet).catch(() => null),
      platform.pool.reconcile(wallet).catch((): { hash?: string; status: string } => ({ status: "unavailable" })),
      action.asksApproval
        ? platform.pool.withdrawalState().catch(() => null)
        : Promise.resolve(null),
    ]);

    const parts: string[] = [];

    if (pending?.stage === "signed") {
      parts.push(
        `You have a signed pool transaction (${shortAddress(pending.transaction.hash)}) waiting to be submitted in Settings → Privacy Pools.`,
      );
    } else if (reconcile.hash && reconcile.status === "confirmed") {
      parts.push(`Your pool transaction (${shortAddress(reconcile.hash)}) is confirmed on Sepolia.`);
    } else if (reconcile.hash && reconcile.status === "reverted") {
      parts.push(`Your pool transaction (${shortAddress(reconcile.hash)}) reverted on Sepolia.`);
    } else if (reconcile.hash && reconcile.status === "awaitingFinality") {
      parts.push(
        `Your pool transaction (${shortAddress(reconcile.hash)}) is submitted and awaiting finality on Sepolia.`,
      );
    } else if (reconcile.hash) {
      parts.push(
        `Your pool transaction (${shortAddress(reconcile.hash)}) currently reports status: ${reconcile.status}.`,
      );
    } else {
      parts.push("There is no pending Privacy Pool transaction in this wallet.");
    }

    if (action.asksApproval) {
      if (withdrawalState) {
        const aspText =
          withdrawalState.aspStatus === "ready"
            ? "The global Sepolia ASP snapshot is ready"
            : "The global Sepolia ASP snapshot is currently unavailable";
        const vaultText = withdrawalState.vaultPaused ? " (vault paused)." : ".";
        parts.push(
          `${aspText}${vaultText} To check whether a specific deposit note is ASP-approved, unlock it with your PIN in Settings → Privacy Pools (note commitments stay private on-device).`,
        );
      } else {
        parts.push(
          "To check whether a specific deposit note is ASP-approved, open Settings → Privacy Pools and enter your PIN (note commitments stay private on-device).",
        );
      }
    }

    return {
      kind: "answer",
      source: "fast_path",
      reminder: null,
      sessionId,
      messageId,
      text: parts.join(" "),
      warnings: [],
      audit: audit("5_prechecks", "pool.read_status"),
    };
  }

  if (action.kind === "withdraw_draft") {
    if (!platform.pool) {
      return {
        kind: "answer",
        source: "fast_path",
        reminder: null,
        sessionId,
        messageId,
        text: "Privacy Pool withdrawals require the desktop wallet (open and unlock it first).",
        warnings: [],
        audit: audit("5_prechecks", "pool.withdraw_unavailable"),
      };
    }

    const [pending, withdrawalState] = await Promise.all([
      platform.pool.pending(wallet).catch(() => null),
      platform.pool.withdrawalState().catch(() => null),
    ]);

    if (pending) {
      return {
        kind: "answer",
        source: "fast_path",
        reminder: null,
        sessionId,
        messageId,
        text: "You already have a pending Privacy Pool transaction. Submit, discard, or reconcile it in Settings → Privacy Pools before starting a withdrawal.",
        warnings: [],
        audit: audit("5_prechecks", "pool.pending_busy"),
      };
    }

    if (withdrawalState?.vaultPaused) {
      return {
        kind: "answer",
        source: "fast_path",
        reminder: null,
        sessionId,
        messageId,
        text: "The Privacy Pool vault is currently paused on Sepolia.",
        warnings: [],
        audit: audit("5_prechecks", "pool.vault_paused"),
      };
    }

    if (withdrawalState && withdrawalState.aspStatus !== "ready") {
      return {
        kind: "answer",
        source: "fast_path",
        reminder: null,
        sessionId,
        messageId,
        text: "The Sepolia ASP snapshot is currently unavailable, so private withdrawals cannot be prepared right now.",
        warnings: [],
        audit: audit("5_prechecks", "pool.asp_unavailable"),
      };
    }

    let amountWei: string | null = null;
    if (action.amountEth) {
      try {
        const parsed = parseEther(action.amountEth);
        if (parsed <= 0n) {
          return {
            kind: "answer",
            source: "fast_path",
            reminder: null,
            sessionId,
            messageId,
            text: "The withdrawal amount must be greater than zero.",
            warnings: [],
            audit: audit("5_prechecks", "pool.invalid_amount"),
          };
        }
        amountWei = parsed.toString();
      } catch {
        amountWei = null;
      }
    }

    return {
      kind: "pool_withdraw",
      sessionId,
      messageId,
      text: "Prepared a direct Privacy Pool withdrawal draft to your wallet's main account. Review and approve with your PIN below (Rust verifies the note and payout).",
      prefill: {
        wallet,
        txHash: action.txHashHint,
        amountEth: action.amountEth,
        amountWei,
      },
      warnings: [],
      audit: audit("8_decider", "pool.withdraw_draft"),
    };
  }

  // deposit_draft
  if (!platform.pool || !platform.stealth) {
    return {
      kind: "answer",
      source: "fast_path",
      reminder: null,
      sessionId,
      messageId,
      text: "Privacy Pool deposits require the desktop wallet (open and unlock it first).",
      warnings: [],
      audit: audit("5_prechecks", "pool.deposit_unavailable"),
    };
  }

  const [pending, poolState, stealthList] = await Promise.all([
    platform.pool.pending(wallet).catch(() => null),
    platform.pool.state().catch(() => null),
    platform.stealth.list(wallet).catch(() => ({ found: [] })),
  ]);

  if (pending) {
    return {
      kind: "answer",
      source: "fast_path",
      reminder: null,
      sessionId,
      messageId,
      text: "You already have a pending Privacy Pool transaction. Submit, discard, or reconcile it in Settings → Privacy Pools before starting a new deposit.",
      warnings: [],
      audit: audit("5_prechecks", "pool.pending_busy"),
    };
  }

  if (poolState && !poolState.depositEnabled) {
    return {
      kind: "answer",
      source: "fast_path",
      reminder: null,
      sessionId,
      messageId,
      text: "Privacy Pool deposits are currently paused on Sepolia.",
      warnings: [],
      audit: audit("5_prechecks", "pool.deposits_paused"),
    };
  }

  const funded = stealthList.found.filter((f) => BigInt(f.balanceWei) > 0n);
  if (funded.length === 0) {
    return {
      kind: "clarify",
      sessionId,
      messageId,
      text: "No funded stealth addresses were found in this wallet. Scan for stealth payments first, or fund a stealth address.",
      missing: ["fromStealth"],
      options: [{ intent: "educational_query", prompt: "Scan for stealth payments" }],
      warnings: [],
      audit: audit("4_clarify", "pool.no_funded_stealth"),
    };
  }

  const matched = action.addressHint
    ? funded.filter((f) => f.address.toLowerCase() === action.addressHint)
    : funded;

  if (matched.length === 0) {
    return {
      kind: "clarify",
      sessionId,
      messageId,
      text: `Stealth address ${shortAddress(action.addressHint ?? "")} has no available balance. Choose one of your funded stealth addresses instead:`,
      missing: ["fromStealth"],
      options: funded.slice(0, 4).map((f) => ({
        intent: "send_crypto",
        prompt: action.amountEth
          ? `Deposit ${action.amountEth} ETH from stealth address ${f.address} into privacy pool`
          : `Deposit from stealth address ${f.address} into privacy pool`,
      })),
      warnings: [],
      audit: audit("4_clarify", "pool.stealth_not_found"),
    };
  }

  if (matched.length > 1) {
    return {
      kind: "clarify",
      sessionId,
      messageId,
      text: `You have ${matched.length} funded stealth addresses. Which stealth address would you like to deposit from?`,
      missing: ["fromStealth"],
      options: matched.slice(0, 4).map((f) => ({
        intent: "send_crypto",
        prompt: action.amountEth
          ? `Deposit ${action.amountEth} ETH from stealth address ${f.address} into privacy pool`
          : `Deposit from stealth address ${f.address} into privacy pool`,
      })),
      warnings: [],
      audit: audit("4_clarify", "pool.multiple_stealth_addresses"),
    };
  }

  const chosen = matched[0]!;
  const minWei = poolState?.minimumDepositWei ?? "0";
  let amountWei: string | null = null;
  if (action.amountEth) {
    try {
      const parsed = parseEther(action.amountEth);
      if (parsed <= 0n) {
        return {
          kind: "answer",
          source: "fast_path",
          reminder: null,
          sessionId,
          messageId,
          text: "The deposit amount must be greater than zero.",
          warnings: [],
          audit: audit("5_prechecks", "pool.invalid_amount"),
        };
      }
      if (BigInt(minWei) > 0n && parsed < BigInt(minWei)) {
        return {
          kind: "answer",
          source: "fast_path",
          reminder: null,
          sessionId,
          messageId,
          text: `The minimum Privacy Pool deposit is ${formatEther(BigInt(minWei))} ETH.`,
          warnings: [],
          audit: audit("5_prechecks", "pool.below_minimum"),
        };
      }
      if (parsed > BigInt(chosen.balanceWei)) {
        return {
          kind: "answer",
          source: "fast_path",
          reminder: null,
          sessionId,
          messageId,
          text: `Stealth address ${shortAddress(chosen.address)} holds ${formatEther(BigInt(chosen.balanceWei))} ETH, which is less than ${action.amountEth} ETH.`,
          warnings: [],
          audit: audit("5_prechecks", "pool.insufficient_stealth_balance"),
        };
      }
      amountWei = parsed.toString();
    } catch {
      amountWei = null;
    }
  }

  return {
    kind: "pool_deposit",
    sessionId,
    messageId,
    text: `Prepared a Privacy Pool deposit draft from stealth address ${shortAddress(chosen.address)} (${formatEther(BigInt(chosen.balanceWei))} ETH available). Review and approve with your PIN below.`,
    prefill: {
      wallet,
      fromStealth: chosen.address,
      amountEth: action.amountEth,
      amountWei,
      stealthBalanceWei: chosen.balanceWei,
      minimumDepositWei: minWei,
    },
    warnings: [],
    audit: audit("8_decider", "pool.deposit_draft"),
  };
}
