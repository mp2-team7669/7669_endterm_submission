/**
 * Manage the followed ERC-20 token list and inspect silently muted unlisted tokens from the CLI
 * (`pnpm harness tokens ...`), the interactive `/tokens` command inside `start` / `chat`, and plain words in
 * `ask` / `chat` (reply kind "token": `runTokenRequest`). One copy of the list and reply logic, shared with the
 * app's chat (pipeline/harness/appTokens.ts); the same Rust storage (paws-storage `tokens.*`) as the app.
 */
import { getAddress } from "viem";
import { findKnownToken, SEPOLIA } from "../../src/chain/config";
import { confirmTokenCard, mergeFollowed, tokenLines, tokenReply, tokenSymbol, type TokenCardAction, type TokenStore } from "../../src/pipeline/harness/appTokens";
import type { FollowedTokensConfig, UnlistedTokenEntry } from "../../src/platform/types";
import type { TokenRequest } from "../../src/schemas/harness";
import { readOnlyHistory, Declined } from "./actions";
import { EXIT, UsageError, type Args } from "./args";
import { clean, printTable } from "./render";
import { openLocalData, type LocalData, type TxHistory } from "./storage";
import { assertInteractive, Terminal } from "./terminal";

export const TOKENS_HELP = `Manage followed ERC-20 tokens for incoming payment alerts (Sepolia)
  pnpm harness tokens list                                        Show active followed tokens + ETH
  pnpm harness tokens add <0x...> [--symbol SYM] [--decimals N]   Follow an ERC-20 contract (alias: follow)
  pnpm harness tokens remove <0x...|SYMBOL>                       Stop following a token (aliases: unfollow, pop)
  pnpm harness tokens muted                                       Show silently muted unlisted tokens
  pnpm harness tokens ignore <0x...>                              Dismiss a muted unlisted token
  Or in words: pnpm harness ask "show my followed tokens" | "follow USDC" | "unfollow DAI" (changes ask y/N first)`;

const shortAddr = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

/** Platform.followedTokens over the terminal's encrypted local data: paws-storage `tokens.*`, the app's own Rust storage. */
export function tokenStore(core: Pick<LocalData, "call">): TokenStore {
  return {
    get: () => core.call<FollowedTokensConfig>("tokens.followed"),
    follow: (chainId, address, symbol, decimals) => core.call<FollowedTokensConfig>("tokens.follow", { chainId, address, symbol, decimals }),
    unfollow: (chainId, address) => core.call<FollowedTokensConfig>("tokens.unfollow", { chainId, address }),
    listUnlisted: () => core.call<UnlistedTokenEntry[]>("tokens.unlisted"),
    dismissUnlisted: (chainId, address) => core.call<UnlistedTokenEntry[]>("tokens.unlisted.dismiss", { chainId, address }),
  };
}

function cardRows(c: TokenCardAction): [string, string][] {
  const rows: [string, string][] = [
    ["Change", c.action === "follow" ? "follow" : c.action === "unfollow" ? "stop following" : "remove from muted"],
    ["Token", c.label],
    ["Contract", getAddress(c.address)],
  ];
  if (c.action === "follow") rows.push(["Symbol", c.symbol ?? "-"], ["Decimals", c.decimals === null ? "-" : String(c.decimals)]);
  rows.push(["Network", "Sepolia (eip155:11155111)"]);
  return rows;
}

export type TokenOutcome = "read" | "saved" | "cancelled" | "refused";

/**
 * A token request from chat (reply kind "token") in the terminal: the app's reply and card code over paws-storage.
 * A read prints the stored list. A change shows every value, then asks y/N in a real terminal (piped input is
 * refused, as for signing); only a "y" saves it, once, and Rust checks it again. Never throws for a refusal.
 */
export async function runTokenRequest(core: Pick<LocalData, "call">, term: Pick<Terminal, "approve">, request: TokenRequest): Promise<TokenOutcome> {
  const store = tokenStore(core);
  const r = await tokenReply(request, store);
  console.log(`     ${clean(r.line).replace(/\n/gu, "\n     ")}`);
  if (!r.card) return "read";
  printTable("TOKEN CHANGE (nothing saved yet)", cardRows(r.card));
  if (!(await term.approve("     Save this change?"))) {
    console.log("     Cancelled: nothing changed.");
    return "cancelled";
  }
  const done = await confirmTokenCard(r.card, store);
  console.log(`     ${clean(done.line)}`);
  return done.ok ? "saved" : "refused";
}

function parseAddress(raw: string | undefined, usage: string): string {
  if (!raw || !/^0x[0-9a-fA-F]{40}$/u.test(raw.trim())) throw new UsageError(usage);
  return getAddress(raw.trim()).toLowerCase();
}

function parseDecimals(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 36) throw new UsageError("--decimals must be an integer between 0 and 36.");
  return n;
}

/** Shared handler for both `pnpm harness tokens ...` and `/tokens ...` inside interactive chat. */
export async function handleTokensCommand(
  storage: Pick<LocalData, "call">,
  sub: string | undefined,
  rest: string[],
  flags?: Pick<Args, "v">,
): Promise<void> {
  const action = (sub ?? "list").toLowerCase();
  if (action === "help") {
    console.log(TOKENS_HELP);
    return;
  }
  if (action === "list") {
    const cfg = await storage.call<FollowedTokensConfig>("tokens.followed");
    const list = mergeFollowed(SEPOLIA, cfg);
    const rows: [string, string][] = [["ETH", "Native Ether (always followed)"]];
    for (const t of list) {
      rows.push([clean(t.symbol), `${t.address}  (${t.decimals ?? "?"} dec, ${t.source})`]);
    }
    printTable("Followed tokens (Sepolia)", rows);
    return;
  }
  if (action === "add" || action === "follow") {
    const addr = parseAddress(rest[0], "usage: tokens add <0x...> [--symbol SYM] [--decimals N]");
    const sym = tokenSymbol(flags?.v.get("--symbol") ?? rest[1]);
    if (!sym.ok) throw new UsageError(tokenLines.badSymbol);
    const symbol = sym.symbol;
    const decimals = parseDecimals(flags?.v.get("--decimals") ?? rest[2]);
    await storage.call<FollowedTokensConfig>("tokens.follow", { chainId: SEPOLIA, address: addr, symbol, decimals });
    const known = findKnownToken(SEPOLIA, addr);
    const label = symbol ?? known?.symbol ?? shortAddr(addr);
    console.log(`Followed ${clean(label)} (${addr}).`);
    return;
  }
  if (action === "remove" || action === "unfollow" || action === "pop") {
    const ref = rest[0]?.trim();
    if (!ref) throw new UsageError("usage: tokens remove <0x...|SYMBOL>");
    // As in chat: only a token that is followed now can be removed (an unknown address used to be recorded as removed).
    const cfg = await storage.call<FollowedTokensConfig>("tokens.followed");
    const isAddr = /^0x[0-9a-fA-F]{40}$/u.test(ref);
    const match = mergeFollowed(SEPOLIA, cfg).find((t) => (isAddr ? t.address === ref.toLowerCase() : t.symbol.toLowerCase() === ref.toLowerCase()));
    if (!match) throw new UsageError(`No followed token matched '${clean(ref)}'. See: pnpm harness tokens list`);
    const addr = match.address;
    await storage.call<FollowedTokensConfig>("tokens.unfollow", { chainId: SEPOLIA, address: addr });
    console.log(`Removed ${addr} from followed tokens.`);
    return;
  }
  if (action === "muted" || action === "unlisted") {
    const list = (await storage.call<UnlistedTokenEntry[]>("tokens.unlisted")).filter((u) => u.chainId === SEPOLIA);
    if (list.length === 0) {
      console.log("No muted unlisted tokens recorded.");
      return;
    }
    printTable(
      `Muted unlisted tokens (${list.length})`,
      list.map((u) => [clean(`${u.lastAmount} ${u.displayAsset}`), `${u.address}  (sender ${shortAddr(u.sender)})`]),
    );
    return;
  }
  if (action === "ignore" || action === "dismiss") {
    const addr = parseAddress(rest[0], "usage: tokens ignore <0x...>");
    await storage.call<UnlistedTokenEntry[]>("tokens.unlisted.dismiss", { chainId: SEPOLIA, address: addr });
    console.log(`Ignored unlisted token ${addr}.`);
    return;
  }
  throw new UsageError(`unknown tokens action '${clean(action)}' (expected list, add, remove, muted, ignore)`);
}

/**
 * `pnpm harness ask "<token request>"`: the reply needs the encrypted local data, so this runs only in a real
 * terminal. It uses the local data (and terminal) already open for --wallet, else opens them (device password).
 * Exit: ok for a read or a saved change, declined when cancelled or locked, error when Rust refused the change.
 */
export async function askTokens(args: Args, request: TokenRequest, open: { core: Pick<LocalData, "call">; term: Terminal } | null): Promise<number> {
  assertInteractive();
  const term = open?.term ?? new Terminal();
  let history: TxHistory | null = null;
  try {
    let core = open?.core ?? null;
    if (!core) {
      history = await openLocalData(term, args, readOnlyHistory);
      if (!history.wallet) throw new Declined("followed tokens need encrypted local data (run without --no-storage)");
      core = history.wallet;
    }
    const outcome = await runTokenRequest(core, term, request);
    return outcome === "refused" ? EXIT.error : outcome === "cancelled" ? EXIT.declined : EXIT.ok;
  } catch (e) {
    if (e instanceof Declined) {
      console.log(`Cancelled: ${clean(e.message)}`);
      return EXIT.declined;
    }
    throw e;
  } finally {
    if (!open) term.close();
    history?.close();
  }
}

/** CLI entrypoint: `pnpm harness tokens ...`. */
export async function tokensCmd(args: Args): Promise<number> {
  const [sub, ...rest] = args.pos;
  if (sub === "help" || args.b.has("--help")) {
    console.log(TOKENS_HELP);
    return EXIT.ok;
  }
  assertInteractive();
  const term = new Terminal();
  let history: TxHistory | null = null;
  try {
    history = await openLocalData(term, args, readOnlyHistory);
    if (!history.wallet) throw new Declined("followed tokens need encrypted local data (run without --no-storage)");
    await handleTokensCommand(history.wallet, sub, rest, args);
    return EXIT.ok;
  } catch (e) {
    if (e instanceof Declined) {
      console.log(`Cancelled: ${clean(e.message)}`);
      return EXIT.declined;
    }
    throw e;
  } finally {
    term.close();
    history?.close();
  }
}
