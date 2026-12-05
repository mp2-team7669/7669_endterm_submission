/**
 * Real token balances per address (desktop app), kept live by the chain reading pipeline
 * (@paws/core/chain, backend/src/chain/README.md):
 *
 *   one block poller (eth_blockNumber + block headers, reorg-aware) ──new block──►
 *     for every watched address: ETH (eth_getBalance) + ERC-20s (balanceOf via Multicall3),
 *     all read at that same block, so the numbers line up.
 *
 * Every read goes through the sidecar's read-only rpc.read (createPlatformRpcClient), never fetch()
 * from the webview (the CSP blocks it). The poller runs fast while a transaction is waiting,
 * normally otherwise, and slowly while the window is hidden. Shared by the home screen, Accounts &
 * wallets, the account dropdown and the Send / Swap flows.
 *
 * There is no price source yet, so real holdings carry `priceKnown: false` and the screens show
 * amounts without USD values. TODO(backend): a price feed (the CSP still has YOUR-PRICE-API-HOST).
 */
import { useEffect } from "react";
import { create } from "zustand";
import { createTauriPlatform } from "@paws/core/platform/tauri";
import { createBlockPoller, formatUnits, getChain, getEthBalance, getTokenBalances, SEPOLIA, type BlockPoller, type RpcClient } from "@paws/core/chain";
import { createPlatformRpcClient } from "@paws/core/chain/readRpc";
import sepoliaTokens from "@paws/core/swap/sepolia.json";
import { errorMessage, hasBackend } from "./api";
import type { TokenHolding } from "./mockData";

const NETWORK = "Sepolia";
const chain = getChain(SEPOLIA);
const NATIVE = "0x0000000000000000000000000000000000000000";

/** The tokens PAWS supports on Sepolia (the same list the swap aggregator and `balances` use). */
const TOKENS = sepoliaTokens.tokens.map((t) => ({ symbol: t.symbol, name: t.name, address: t.address.toLowerCase(), decimals: t.decimals }));
const ERC20S = TOKENS.filter((t) => t.address !== NATIVE);

interface Entry {
  tokens: TokenHolding[];
  loading: boolean;
  error: string | null;
  loadedAt: number | null;
  /** Block the balances were read at. */
  block: string | null;
}

interface HoldingsState {
  byAddress: Record<string, Entry>;
  /** Reads (or re-reads) one address now, at the latest block. */
  load: (address: string) => Promise<void>;
}

const empty: Entry = { tokens: [], loading: false, error: null, loadedAt: null, block: null };

// ---------------------------------------------------------------- the shared reader + poller

let rpc: RpcClient | null = null;
let poller: BlockPoller | null = null;
/** Addresses on screen, with how many components watch each. */
const watched = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();
/** Transactions waiting for confirmation; the poller runs fast while any are. */
let pendingTx = 0;

function reader(): RpcClient {
  rpc ??= createPlatformRpcClient(createTauriPlatform().rpc);
  return rpc;
}

function patch(key: string, e: Partial<Entry>) {
  useHoldingsStore.setState((s) => ({ byAddress: { ...s.byAddress, [key]: { ...(s.byAddress[key] ?? empty), ...e } } }));
}

/**
 * ETH + every supported token for one address, at one block. A token that couldn't be read keeps its last value read,
 * or is left out: it is never shown as 0 (postmortem R-113).
 */
async function read(address: string, block: bigint | "latest", previous: TokenHolding[]): Promise<{ tokens: TokenHolding[]; unreadable: string[] }> {
  const deps = { rpc: reader(), chain };
  const [eth, erc20] = await Promise.all([getEthBalance(deps.rpc, address, block), getTokenBalances(deps, address, ERC20S.map((t) => t.address), block)]);
  const unreadable: string[] = [];
  const tokens = TOKENS.flatMap((t) => {
    const raw = t.address === NATIVE ? eth : (erc20.get(t.address) ?? null);
    if (raw !== null) return [toHolding(t.symbol, t.name, formatUnits(raw, t.decimals))];
    unreadable.push(t.symbol);
    return previous.filter((h) => h.symbol === t.symbol);
  });
  return { tokens, unreadable };
}

function refresh(address: string, block: bigint | "latest"): Promise<void> {
  const key = address.toLowerCase();
  const running = inFlight.get(key);
  if (running) return running;
  if ((useHoldingsStore.getState().byAddress[key]?.loadedAt ?? null) === null) patch(key, { loading: true, error: null });
  const p = read(key, block, useHoldingsStore.getState().byAddress[key]?.tokens ?? [])
    .then(({ tokens, unreadable }) =>
      patch(key, {
        tokens,
        loading: false,
        loadedAt: Date.now(),
        block: block === "latest" ? null : block.toString(),
        error: unreadable.length ? `Couldn't read ${unreadable.join(", ")} right now.` : null,
      }),
    )
    .catch((e: unknown) => patch(key, { loading: false, error: errorMessage(e) }))
    .finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

function ensurePoller() {
  if (poller || !hasBackend()) return;
  poller = createBlockPoller(reader(), { intervals: { fast: 2_000, normal: 4_000, background: 30_000 } });
  // Each new block: re-read every watched address at that block (balances can't change between blocks).
  poller.onNewBlocks(async (range) => {
    await Promise.all([...watched.keys()].map((a) => refresh(a, range.to)));
  });
  poller.onReorg(async () => {
    await Promise.all([...watched.keys()].map((a) => refresh(a, "latest")));
  });
  // TODO(frontend) in chain/README.md: slow down while the window is hidden.
  document.addEventListener("visibilitychange", applyMode);
  applyMode();
  poller.start();
}

function applyMode() {
  poller?.setMode(document.hidden ? "background" : pendingTx > 0 ? "fast" : "normal");
}

function watch(address: string) {
  const key = address.toLowerCase();
  watched.set(key, (watched.get(key) ?? 0) + 1);
  ensurePoller();
  const have = useHoldingsStore.getState().byAddress[key];
  if (!have?.loadedAt) void refresh(key, "latest"); // show something now, not at the next block
  return () => {
    const n = (watched.get(key) ?? 1) - 1;
    if (n <= 0) watched.delete(key);
    else watched.set(key, n);
  };
}

/**
 * A transaction is waiting for confirmation: poll fast until `done()` is called, so the new
 * balances show as soon as it's in a block.
 */
export function pollFastWhilePending(): () => void {
  pendingTx += 1;
  applyMode();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    pendingTx = Math.max(0, pendingTx - 1);
    applyMode();
  };
}

export const useHoldingsStore = create<HoldingsState>()(() => ({
  byAddress: {},
  load: (address) => (hasBackend() ? refresh(address, "latest") : Promise.resolve()),
}));

function toHolding(symbol: string, name: string, text: string): TokenHolding {
  return {
    id: `${symbol}-${NETWORK}`,
    symbol,
    name,
    network: NETWORK,
    balance: Number(text),
    balanceText: text,
    priceUsd: 0,
    priceKnown: false,
    change24hPct: 0,
  };
}

/** The entry for one address (empty until loaded). */
export function useHoldings(address: string | undefined): Entry {
  return useHoldingsStore((s) => (address ? (s.byAddress[address.toLowerCase()] ?? empty) : empty));
}

/** Keeps these addresses' balances live (read now, then on every new block) while `enabled`. */
export function useLoadHoldings(addresses: string[], enabled: boolean) {
  const key = addresses.map((a) => a.toLowerCase()).join(",");
  useEffect(() => {
    if (!enabled || !hasBackend() || !key) return;
    const stops = key.split(",").map((a) => watch(a));
    return () => stops.forEach((stop) => stop());
  }, [enabled, key]);
}

/** "0.4211 ETH" for an account row, once its balances are loaded. */
export function ethLabel(entry: Entry): string | undefined {
  if (!entry.loadedAt) return entry.loading ? "…" : undefined;
  const eth = entry.tokens.find((t) => t.symbol === "ETH");
  if (!eth) return undefined;
  const n = eth.balance;
  return `${n === 0 ? "0" : n.toLocaleString("en-US", { maximumFractionDigits: n >= 1 ? 4 : 6 })} ETH`;
}
