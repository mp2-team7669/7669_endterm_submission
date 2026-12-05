/**
 * Followed / unlisted token list management from chat. One copy for both places that offer it: the app's chat
 * (app.ts, pre-turn after checkWholeMessage) and the terminal (`pnpm harness ask` / `chat`, reply kind "token",
 * and `pnpm harness tokens`). Reads answer immediately with fixed lines; changes return a card and save only when
 * the user confirms it (`confirmTokenCard`), which checks the values again; Rust checks them a last time.
 * Nothing reaches a model.
 */
import { getAddress } from "viem";
import { findKnownToken, getTokenList, mergeFollowed, SEPOLIA, tokenSymbol, type FollowedToken } from "../../chain";
import type { Platform, UnlistedTokenEntry } from "../../platform/types";
import { TOKEN_SYMBOL_RE } from "../../schemas/harness";
import type { TokenAsk } from "../prefs/tokens";

export const TOKEN_RULE = "tokens.from_chat";

export type TokenStore = NonNullable<Platform["followedTokens"]>;

export type TokenCardAction =
  | { action: "follow"; chainId: string; address: string; symbol: string | null; decimals: number | null; label: string }
  | { action: "unfollow"; chainId: string; address: string; label: string }
  | { action: "ignore_unlisted"; chainId: string; address: string; label: string };

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/u;
const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export { mergeFollowed, tokenSymbol, type FollowedToken };

const MAX_REASON = 200;
/** Rust's message for a refused change (fixed, user-facing text: storage.rs, commands/notifications.rs), or null. */
export function storageReason(e: unknown): string | null {
  const m = e instanceof Error ? e.message : typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : null;
  const line = m?.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/gu, " ").trim();
  return line ? line.slice(0, MAX_REASON) : null;
}

export const tokenLines = {
  unavailable: "Token watchlist isn't available right now (unlock local storage first).",
  failed: "I couldn't update your followed tokens right now, so nothing changed.",
  refused: (reason: string) => `Nothing changed: ${reason}`,
  expired: "That card expired or was already used, so nothing changed. Ask again.",
  needAddress: (sym: string) =>
    `I don't have a verified address for "${sym}". Give its 0x contract address, e.g. "follow token 0x...".`,
  badSymbol: "That symbol isn't valid: use 1-16 letters, digits, '.', '_' or '-', starting with a letter.",
  notFollowed: (ref: string) => `"${ref}" is not currently in your followed tokens list.`,
  notUnlisted: (ref: string) => `"${ref}" is not in your muted unlisted tokens list.`,
  whichFollowed: (symbols: string[]) =>
    symbols.length
      ? `Which token should I stop following? You follow: ${symbols.join(", ")}. Say "unfollow SYMBOL" or give its 0x address.`
      : "You don't follow any ERC-20 tokens, so there is nothing to unfollow.",
  whichUnlisted: (symbols: string[]) =>
    symbols.length
      ? `Which muted token should I remove? Muted: ${symbols.join(", ")}. Say "ignore unlisted token SYMBOL" or give its 0x address.`
      : "You have no muted unlisted tokens right now.",
  confirmFollow: "Follow this token for incoming transfer notifications?",
  confirmUnfollow: "Stop following this token for incoming transfer notifications?",
  confirmIgnore: "Remove this token from your muted unlisted list?",
  followed: (label: string) => `Saved: now following ${label}.`,
  unfollowed: (label: string) => `Saved: stopped following ${label}.`,
  ignored: (label: string) => `Removed ${label} from muted unlisted tokens.`,
} as const;

function formatFollowedList(tokens: FollowedToken[]): string {
  if (tokens.length === 0) return "No ERC-20 tokens are currently followed (only incoming ETH notifies).";
  return [
    "Followed tokens (Sepolia) + ETH:",
    ...tokens.map((t) => `• ${t.symbol} (${shortAddr(t.address)}${t.decimals !== null ? `, ${t.decimals} dec` : ""}${t.source === "custom" ? ", custom" : ""})`),
    "Use Settings or ask here to follow or unfollow a token.",
  ].join("\n");
}

function formatUnlistedList(items: UnlistedTokenEntry[]): string {
  const filtered = items.filter((i) => i.chainId === SEPOLIA);
  if (filtered.length === 0) return "You have no muted unlisted tokens right now.";
  return [
    `Muted unlisted tokens (${filtered.length}):`,
    ...filtered.slice(0, 10).map((i) => `• ${i.lastAmount} ${i.displayAsset} (${shortAddr(i.address)})`),
    "Review or follow any of them in Notifications or say \"follow token 0x...\".",
  ].join("\n");
}

const LISTED = 10;

/** Builds a deterministic reply and optional confirmation card for a parsed token-list ask. Never throws. */
export async function tokenReply(ask: TokenAsk, store: TokenStore): Promise<{ line: string; card: TokenCardAction | null }> {
  try {
    const chainId = SEPOLIA;
    switch (ask.kind) {
      case "list_followed": {
        const cfg = await store.get();
        return { line: formatFollowedList(mergeFollowed(chainId, cfg)), card: null };
      }
      case "list_unlisted": {
        const unlisted = await store.listUnlisted();
        return { line: formatUnlistedList(unlisted), card: null };
      }
      case "follow": {
        const sym = tokenSymbol(ask.symbol);
        if (!sym.ok) return { line: tokenLines.badSymbol, card: null };
        const [cfg, unlisted] = await Promise.all([store.get(), store.listUnlisted()]);
        let addr = ask.address ? ask.address.toLowerCase() : null;
        if (!addr && sym.symbol) {
          const symLower = sym.symbol.toLowerCase();
          const known = getTokenList(chainId).find((t) => t.symbol.toLowerCase() === symLower);
          const muted = unlisted.find((u) => u.chainId === chainId && u.displayAsset.toLowerCase() === symLower);
          const added = cfg.added.find((a) => a.chainId === chainId && a.symbol?.toLowerCase() === symLower);
          addr = known?.address.toLowerCase() ?? muted?.address.toLowerCase() ?? added?.address.toLowerCase() ?? null;
          if (!addr) return { line: tokenLines.needAddress(sym.symbol), card: null };
        }
        if (!addr) return { line: tokenLines.failed, card: null };
        const checksummed = getAddress(addr);
        const known = findKnownToken(chainId, addr);
        const symbol = sym.symbol ?? known?.symbol ?? null;
        const decimals = ask.decimals ?? known?.decimals ?? null;
        const labelText = symbol ? `${symbol} (${shortAddr(checksummed)})` : checksummed;
        return {
          line: tokenLines.confirmFollow,
          card: { action: "follow", chainId, address: addr, symbol, decimals, label: `Follow token: ${labelText}` },
        };
      }
      case "unfollow": {
        const list = mergeFollowed(chainId, await store.get());
        if (!ask.address && !ask.symbol) return { line: tokenLines.whichFollowed(list.slice(0, LISTED).map((t) => t.symbol)), card: null };
        const target = ask.address
          ? list.find((t) => t.address === ask.address!.toLowerCase())
          : list.find((t) => t.symbol.toLowerCase() === ask.symbol?.toLowerCase());
        if (!target) return { line: tokenLines.notFollowed(ask.address ?? ask.symbol ?? ""), card: null };
        return {
          line: tokenLines.confirmUnfollow,
          card: { action: "unfollow", chainId, address: target.address, label: `Unfollow: ${target.symbol} (${shortAddr(target.address)})` },
        };
      }
      case "ignore_unlisted": {
        const unlisted = (await store.listUnlisted()).filter((u) => u.chainId === chainId);
        if (!ask.address && !ask.symbol) return { line: tokenLines.whichUnlisted(unlisted.slice(0, LISTED).map((u) => u.displayAsset)), card: null };
        const target = ask.address
          ? unlisted.find((u) => u.address.toLowerCase() === ask.address!.toLowerCase())
          : unlisted.find((u) => u.displayAsset.toLowerCase() === ask.symbol?.toLowerCase());
        if (!target) return { line: tokenLines.notUnlisted(ask.address ?? ask.symbol ?? ""), card: null };
        return {
          line: tokenLines.confirmIgnore,
          card: {
            action: "ignore_unlisted",
            chainId,
            address: target.address.toLowerCase(),
            label: `Ignore muted: ${target.displayAsset} (${shortAddr(target.address)})`,
          },
        };
      }
    }
  } catch {
    return { line: tokenLines.unavailable, card: null };
  }
}

function stillValid(c: TokenCardAction): boolean {
  if (c.chainId !== SEPOLIA || !ADDRESS_RE.test(c.address)) return false;
  if (c.action === "follow") {
    if (c.decimals !== null && (!Number.isInteger(c.decimals) || c.decimals < 0 || c.decimals > 36)) return false;
    if (c.symbol !== null && !TOKEN_SYMBOL_RE.test(c.symbol)) return false;
  }
  return true;
}

/**
 * Confirms a pending token card: checks its values again, then Rust saves (and checks them a last time). A refusal
 * says why when Rust gave a reason (the 200-token limit, locked data); nothing is reported as saved unless it was.
 */
export async function confirmTokenCard(c: TokenCardAction, store: TokenStore): Promise<{ ok: boolean; line: string }> {
  if (!stillValid(c)) return { ok: false, line: tokenLines.failed };
  try {
    const label = shortAddr(getAddress(c.address));
    if (c.action === "follow") {
      await store.follow(c.chainId, c.address, c.symbol, c.decimals);
      return { ok: true, line: tokenLines.followed(c.symbol ? `${c.symbol} (${label})` : label) };
    }
    if (c.action === "unfollow") {
      await store.unfollow(c.chainId, c.address);
      return { ok: true, line: tokenLines.unfollowed(label) };
    }
    await store.dismissUnlisted(c.chainId, c.address);
    return { ok: true, line: tokenLines.ignored(label) };
  } catch (e) {
    const reason = storageReason(e);
    return { ok: false, line: reason ? tokenLines.refused(reason) : tokenLines.failed };
  }
}
