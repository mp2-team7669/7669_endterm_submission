// @pipeline pnl
/**
 * "Am I in profit on ETH?" in the app's chat, answered by code (app only, before the turn). The
 * chat-intent model (config/chat_svm.json) says it's a P&L question; the numbers come from
 * @paws/core/portfolio, the same loader and maths as the P&L screens. Nothing here reaches a model:
 * the reply is a fixed template filled with the user's own values.
 */
import { formatUnits, getChain, getEthBalance, getTokenBalances, SEPOLIA } from "../../chain";
import { createPlatformRpcClient } from "../../chain/readRpc";
import { loadPnlInputs, pnlFrom, type PnlResult, type TokenPnl } from "../../portfolio";
import type { Platform } from "../../platform/types";
import sepoliaTokens from "../../swap/sepolia.json";
import { CHAT_INTENT_MARGIN, type ChatIntent } from "../prefs/classify";

export const PNL_RULE = "pnl.from_chat";

/** Payment words: a message that also asks to move money goes to the turn whole. */
const ACTS = /\b(?:send|sent|pay|paid|transfer|swap|buy|sell|bech|bhej\w*|kharid\w*|withdraw|deposit|bridge|approve)\b/iu;
const TOKEN = /\b(eth|ether|ethereum|weth|usdc|usdt|dai)\b/iu;
const SYMBOL: Record<string, string> = { eth: "ETH", ether: "ETH", ethereum: "ETH", weth: "WETH", usdc: "USDC", usdt: "USDT", dai: "DAI" };

/** The whole message is a P&L question (the model's label, with margin) and asks nothing else. */
export function isPnlQuestion(intent: ChatIntent | null, text: string): boolean {
  return intent !== null && intent.label === "pnl" && intent.margin >= CHAT_INTENT_MARGIN && !ACTS.test(text);
}

/** The token the message names, if any. */
export function namedToken(text: string): string | null {
  const m = TOKEN.exec(text);
  return m ? SYMBOL[m[1]!.toLowerCase()]! : null;
}

const NATIVE = "0x0000000000000000000000000000000000000000";
/** The tokens the home screen shows (frontend features/wallet/holdings.ts reads the same list). */
const TOKENS = sepoliaTokens.tokens.map((t) => ({ symbol: t.symbol, address: t.address.toLowerCase(), decimals: t.decimals }));

/** Live balances (symbol → amount) of one account, over the sidecar's RPC. Throws if they can't be read. */
async function balancesOf(platform: Pick<Platform, "rpc">, account: string): Promise<Record<string, number>> {
  const rpc = createPlatformRpcClient(platform.rpc);
  const erc20 = TOKENS.filter((t) => t.address !== NATIVE);
  const [eth, tokens] = await Promise.all([getEthBalance(rpc, account), getTokenBalances({ rpc, chain: getChain(SEPOLIA) }, account, erc20.map((t) => t.address))]);
  const out: Record<string, number> = { ETH: Number(formatUnits(eth, 18)) };
  for (const t of erc20) {
    const raw = tokens.get(t.address) ?? null;
    if (raw !== null) out[t.symbol] = Number(formatUnits(raw, t.decimals));
  }
  return out;
}

/** Today's USD prices (the sidecar's feed); a stale or missing price is left out. */
async function pricesNow(platform: Pick<Platform, "prices">): Promise<Record<string, number>> {
  const r = await platform.prices.get();
  const out: Record<string, number> = {};
  for (const p of r.prices) if (p.usd !== null && !p.stale) out[p.symbol] = Number(p.usd);
  return out;
}

const usd = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);
const signed = (n: number) => (Math.abs(n) < 0.005 ? usd(0) : `${n < 0 ? "−" : "+"}${usd(Math.abs(n))}`);
const pct = (n: number | null) => (n === null ? "" : ` (${n < 0 ? "−" : "+"}${Math.abs(n).toFixed(1)}%)`);
const amount = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 1 ? 4 : 6 });

export const pnlLines = {
  footer: "Sepolia, priced as mainnet. Gas isn't included. Not tax advice.",
  noHistory: "I couldn't read your transaction history right now, so I can't work out your P&L. Please try again.",
  noBalances: "I couldn't read your balances right now, so I can't work out your P&L. Please try again.",
  nothing: "You don't hold anything with a known cost yet, so there's no P&L to show.",
  notHeld: (token: string) => `You don't hold any ${token} and haven't swapped it, so there's no P&L for it.`,
  noPrice: (token: string) => `${token}'s price isn't available right now, so I can't work out its P&L. Please try again in a minute.`,
} as const;

/** One token's line: "ETH: +$12.40 (+0.7%) since you got it · holding 2.716 ETH · avg cost $1,676.02 (estimated) · realized $0.00". */
export function tokenLine(t: TokenPnl): string {
  if (t.tracked <= 0 && t.realized === 0) return `${t.token}: ${amount(t.untracked)} ${t.token} with no known cost, so no P&L.`;
  if (t.tracked > 0 && t.unrealized === null) return pnlLines.noPrice(t.token);
  const parts = [
    t.tracked > 0 ? `${t.token}: ${signed(t.unrealized!)}${pct(t.unrealizedPct)} since you got it` : `${t.token}: nothing held now`,
    `holding ${amount(t.held)} ${t.token}`,
    ...(t.avgCost !== null ? [`avg cost ${usd(t.avgCost)}${t.estimated > 0 ? " (estimated)" : ""}`] : []),
    `realized from swaps ${signed(t.realized)}`,
  ];
  const untracked = t.untracked > 0 ? ` ${amount(t.untracked)} ${t.token} has no known cost, so it isn't included.` : "";
  return `${parts.join(" · ")}.${untracked}`;
}

/** The reply: one token's line, or the total plus a line per token. */
export function pnlReply(result: PnlResult, token: string | null): string {
  if (token) {
    const t = result.tokens.find((x) => x.token === token);
    return t ? `${tokenLine(t)}\n${pnlLines.footer}` : pnlLines.notHeld(token);
  }
  const shown = result.tokens.filter((t) => t.tracked > 0 || t.realized !== 0 || t.untracked > 0);
  if (!shown.some((t) => t.tracked > 0 || t.realized !== 0)) return pnlLines.nothing;
  const { unrealized, unrealizedPct, realized } = result.total;
  const head = unrealized === null ? "Your P&L: some prices aren't available right now." : `Your P&L: ${signed(unrealized)}${pct(unrealizedPct)} on what you hold now · realized from swaps ${signed(realized)}.`;
  return [head, ...shown.map((t) => `• ${tokenLine(t)}`), pnlLines.footer].join("\n");
}

/** Reads everything and builds the reply. Never throws: a read that fails gets its fixed line. */
export async function answerPnl(platform: Pick<Platform, "rpc" | "prices" | "storage"> & Partial<Pick<Platform, "transactions" | "market">>, account: string, text: string): Promise<string> {
  const [inputs, balances, prices] = await Promise.all([
    loadPnlInputs(platform, SEPOLIA, account).catch(() => null),
    balancesOf(platform, account).catch(() => null),
    pricesNow(platform).catch(() => ({}) as Record<string, number>),
  ]);
  if (!inputs) return pnlLines.noHistory;
  if (!balances) return pnlLines.noBalances;
  const priceNow = (s: string) => prices[s] ?? (s === "WETH" ? (prices.ETH ?? null) : null);
  return pnlReply(pnlFrom(inputs, balances, priceNow), namedToken(text));
}
