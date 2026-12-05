/**
 * Shared followed-token list merging & symbol validation (one source of truth for
 * Settings, incoming transfer monitor, chat, and CLI).
 */
import { getTokenList } from "./config";
import type { FollowedTokensConfig } from "../platform/types";
import { TOKEN_SYMBOL_RE } from "../schemas/harness";

export const MAX_FOLLOWED_TOKENS = 200;

export interface FollowedToken {
  /** Lowercase 0x address. */
  address: string;
  symbol: string;
  decimals: number | null;
  name?: string;
  source: "default" | "custom";
}

const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * The one symbol rule for Settings, chat, and the terminal: absent is fine (null); otherwise, once trimmed,
 * a letter then up to 15 letters, digits, `.`, `_` or `-`. Anything else is refused.
 */
export function tokenSymbol(raw: string | null | undefined): { ok: true; symbol: string | null } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, symbol: null };
  const s = raw.trim();
  return TOKEN_SYMBOL_RE.test(s) ? { ok: true, symbol: s } : { ok: false };
}

/**
 * The tokens that notify on `chainId`: the curated list minus the ones the user removed, then the user's own
 * additions (an addition of a curated token overrides its symbol / decimals and stays "default"). Deduplicated by
 * address, case-insensitively; curated order first, then additions in the order saved.
 */
export function mergeFollowed(chainId: string, cfg: FollowedTokensConfig): FollowedToken[] {
  const removed = new Set(cfg.removed.filter((r) => r.chainId === chainId).map((r) => r.address.toLowerCase()));
  const byAddr = new Map<string, FollowedToken>();
  for (const t of getTokenList(chainId)) {
    const addr = t.address.toLowerCase();
    if (!removed.has(addr)) {
      byAddr.set(addr, { address: addr, symbol: t.symbol, decimals: t.decimals, name: t.name, source: "default" });
    }
  }
  for (const e of cfg.added) {
    if (e.chainId !== chainId) continue;
    const addr = e.address.toLowerCase();
    const cur = byAddr.get(addr);
    const parsedSym = tokenSymbol(e.symbol);
    const sym = parsedSym.ok ? parsedSym.symbol : null;
    byAddr.set(addr, {
      address: addr,
      symbol: sym ?? cur?.symbol ?? shortAddr(addr),
      decimals: e.decimals ?? cur?.decimals ?? null,
      ...(cur?.name ? { name: cur.name } : {}),
      source: cur ? cur.source : "custom",
    });
  }
  return [...byAddr.values()];
}
