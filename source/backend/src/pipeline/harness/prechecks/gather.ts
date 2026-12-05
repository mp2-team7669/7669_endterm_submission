/**
 * Collects the ChainState the step-5 checks read, through Platform (read-only RPC, wallets, prices,
 * swap quotes) and the Contacts source. Never throws: anything it can't read is left null, and the
 * checks then say nothing about it rather than guess.
 *
 * Runs in the agent worker: only Platform.rpc reads (READ_METHODS), no viem clients, no Node APIs.
 */
import { encodeFunctionData, getAddress, isAddress, namehash, parseAbi, zeroAddress } from "viem";
import { normalize } from "viem/ens";
import { getEthBalance, getTokenBalances } from "../../../chain/balances";
import { getChain, SEPOLIA } from "../../../chain/config";
import { fromQuantity } from "../../../chain/encoding";
import { createPlatformRpcClient } from "../../../chain/readRpc";
import type { RpcClient } from "../../../chain/rpc";
import type { Contacts } from "../../../contacts/types";
import type { Platform } from "../../../platform/types";
import type { HarnessContext } from "../../../schemas/harness";
import type { Leaf } from "../../../schemas/intent";
import { cleanMessage } from "../../../tools/registry";
import { isEth, looksLike, parseAmount, resolveAmount, spentTokenSlot, verifiedToken } from "./facts";
import { slippageBps } from "./swap";
import type { ChainState, QuoteState, RecipientState, SlotValues } from "./types";

/** ENS registry (same address on mainnet and Sepolia). */
export const ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
/** Tip when the node has no eth_maxPriorityFeePerGas (same fallback as tx/fee.ts). TODO(rpc-owner): rough. */
const FALLBACK_TIP = 1_500_000_000n;
const DEFAULT_SLIPPAGE_BPS = 50;

const ensAbi = parseAbi(["function resolver(bytes32 node) view returns (address)", "function addr(bytes32 node) view returns (address)"]);

export interface GatherDeps {
  platform: Pick<Platform, "rpc" | "wallet" | "prices" | "drafts">;
  contacts: Contacts;
  now?: () => number;
}

export interface GatherInput {
  intent: Leaf;
  slots: SlotValues;
  flags: readonly string[];
  ctx: HarnessContext | null;
}

const RECIPIENT_INTENTS = new Set<string>(["send_crypto", "create_schedule"]);
const MONEY_INTENTS = new Set<string>(["send_crypto", "swap_tokens", "create_schedule"]);

async function settle<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

const word = (hex: string): string => `0x${hex.slice(-40)}`;

/** The address an ENS name points to on Sepolia, or null. */
export async function resolveEns(rpc: RpcClient, name: string): Promise<string | null> {
  const node = namehash(normalize(name));
  const resolver = word(await rpc.request<string>("eth_call", [{ to: ENS_REGISTRY, data: encodeFunctionData({ abi: ensAbi, functionName: "resolver", args: [node] }) }, "latest"]));
  if (!isAddress(resolver) || resolver.toLowerCase() === zeroAddress) return null;
  const addr = word(await rpc.request<string>("eth_call", [{ to: resolver, data: encodeFunctionData({ abi: ensAbi, functionName: "addr", args: [node] }) }, "latest"]));
  return isAddress(addr) && addr.toLowerCase() !== zeroAddress ? getAddress(addr) : null;
}

/** What the user typed for the recipient, by kind. */
export function recipientInput(slots: SlotValues): RecipientState["input"] | null {
  const v = slots.recipient?.value?.trim();
  if (v) {
    if (/^0x/i.test(v)) return { kind: "address", value: v };
    if (/\.eth$/i.test(v)) return { kind: "ens", value: v };
    return { kind: "name", value: v };
  }
  const name = slots.recipient_name?.value?.trim();
  return name ? { kind: "name", value: name } : null;
}

async function gatherRecipient(rpc: RpcClient, contacts: Contacts, slots: SlotValues): Promise<RecipientState | null> {
  const input = recipientInput(slots);
  if (!input) return null;
  let matches: RecipientState["matches"] = [];
  let address: string | null = null;
  if (input.kind === "address") address = isAddress(input.value, { strict: false }) ? input.value : null;
  else if (input.kind === "ens") address = await settle(resolveEns(rpc, input.value));
  else {
    matches = (await settle(contacts.findByName(input.value))) ?? [];
    address = matches.length === 1 ? matches[0]!.address : null;
  }
  if (!address) return { input, matches, address: null, code: null, contact: null, lookalike: null };
  const [code, contact, all] = await Promise.all([
    settle(rpc.request<string>("eth_getCode", [address, "latest"])),
    settle(contacts.findByAddress(address)),
    settle(contacts.list()),
  ]);
  const lookalike = (all ?? []).find((c) => looksLike(c.address, address)) ?? null;
  return { input, matches, address, code: typeof code === "string" ? code.toLowerCase() : null, contact, lookalike };
}

async function gatherFee(rpc: RpcClient): Promise<bigint | null> {
  const block = await settle(rpc.request<{ baseFeePerGas?: string } | null>("eth_getBlockByNumber", ["latest", false]));
  if (!block?.baseFeePerGas) return null;
  const tip = await settle(rpc.request<string>("eth_maxPriorityFeePerGas", []));
  return 2n * fromQuantity(block.baseFeePerGas) + (tip ? fromQuantity(tip) : FALLBACK_TIP);
}

async function gatherPrices(platform: GatherDeps["platform"]): Promise<Record<string, number | null>> {
  const r = await settle(platform.prices.get());
  const out: Record<string, number | null> = {};
  for (const p of r?.prices ?? []) out[p.symbol] = p.usd !== null && !p.stale ? Number(p.usd) : null;
  return out;
}

export async function gatherChainState(deps: GatherDeps, input: GatherInput): Promise<ChainState> {
  const now = (deps.now ?? Date.now)();
  const state: ChainState = {
    now,
    rpc: { reachable: false, chainId: null },
    paused: null,
    ownAddresses: [],
    recipient: null,
    balances: {},
    maxFeePerGas: null,
    pricesUsd: {},
    quote: null,
  };
  if (!MONEY_INTENTS.has(input.intent)) {
    const id = await settle(deps.platform.rpc.request("eth_chainId", []));
    state.rpc = { reachable: typeof id === "string", chainId: typeof id === "string" ? Number(fromQuantity(id)) : null };
    return state;
  }

  const rpc = createPlatformRpcClient(deps.platform.rpc);
  const chain = getChain(SEPOLIA);
  const spent = verifiedToken(input.slots[spentTokenSlot(input.intent)]?.value ?? "");
  const from = input.ctx?.from;

  const [chainId, wallets, recipient, eth, tokenBal, fee, prices] = await Promise.all([
    settle(rpc.request<string>("eth_chainId", [])),
    settle(deps.platform.wallet.listWallets()),
    RECIPIENT_INTENTS.has(input.intent) ? gatherRecipient(rpc, deps.contacts, input.slots) : Promise.resolve(null),
    from ? settle(getEthBalance(rpc, from)) : Promise.resolve(null),
    from && spent && !isEth(spent) ? settle(getTokenBalances({ rpc, chain }, from, [spent.address])) : Promise.resolve(null),
    gatherFee(rpc),
    parseAmount(input).kind === "fiat" ? gatherPrices(deps.platform) : Promise.resolve({}),
  ]);

  state.rpc = { reachable: typeof chainId === "string", chainId: typeof chainId === "string" ? Number(fromQuantity(chainId)) : null };
  state.ownAddresses = (wallets ?? []).flatMap((w) => w.accounts.filter((a) => a.chainId.startsWith("eip155:")).map((a) => a.address.toLowerCase()));
  state.recipient = recipient;
  state.balances.ETH = eth;
  if (spent && !isEth(spent)) state.balances[spent.symbol] = tokenBal?.get(spent.address.toLowerCase()) ?? null;
  state.maxFeePerGas = fee;
  state.pricesUsd = prices;

  if (input.intent === "swap_tokens" && !input.flags.includes("exact_output")) {
    state.quote = await gatherQuote(deps.platform, input, state);
  }
  return state;
}

/** A quote for the swap as asked (amount in), to see that a route exists. Null when it can't be asked yet. */
async function gatherQuote(platform: GatherDeps["platform"], input: GatherInput, state: ChainState): Promise<QuoteState | null> {
  const tokenIn = verifiedToken(input.slots.from_token?.value ?? "");
  const tokenOut = verifiedToken(input.slots.to_token?.value ?? "");
  const amount = resolveAmount({ intent: input.intent, slots: input.slots, chain: state });
  if (!tokenIn || !tokenOut || tokenIn.symbol === tokenOut.symbol || !amount) return null;
  const s = input.slots.slippage?.value;
  const bps = s === undefined ? DEFAULT_SLIPPAGE_BPS : slippageBps(s);
  if (bps === null) return null;
  try {
    const q = await platform.drafts.quoteSwap({ tokenIn: tokenIn.symbol, tokenOut: tokenOut.symbol, amountIn: amount.value, slippageBps: bps });
    return { ok: true, amountOut: q.amountOut, priceImpactPct: q.priceImpactPct, estimatedGas: q.best.estimatedGas, routes: q.routes.length };
  } catch (e) {
    return { ok: false, reason: cleanMessage(e instanceof Error ? e.message : String(e)) };
  }
}
