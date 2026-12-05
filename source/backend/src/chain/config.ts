/**
 * Static settings for the chains and tokens the reading pipeline supports.
 *
 * Holds, per chain: its CAIP-2 id (the same "eip155:<id>" format the local database uses),
 * the default RPC URL, how many confirmations count as "confirmed", the block time, how big a
 * log-scan chunk starts at, and the well-known contracts we call (Multicall3, WETH, Uniswap router).
 * Also holds a small curated token list per chain, used for instant balances and "known token" checks.
 *
 * TODO(structure): the planned layout puts this in backend/src/config/ (chains.ts + tokens.ts).
 * It lives in chain/ for now so this work only adds the chain/ and tx/ folders. Move it when
 * config/ is created; nothing else needs to change except the import paths.
 */
import { z } from "zod";
import sepoliaSwapConfig from "../swap/sepolia.json";

export interface ChainConfig {
  /** CAIP-2 id, e.g. "eip155:11155111". Used as the chain key. */
  chainId: string;
  /** Numeric EVM chain id, e.g. 11155111. */
  numericId: number;
  name: string;
  /** Default JSON-RPC endpoint; the user's own setting should replace it. */
  rpcUrl: string;
  /** Ordered fallback endpoints used when the primary public RPC is unavailable or lacks a method. */
  fallbackRpcUrls?: readonly string[];
  /** Blocks on top of a transaction's block before the UI calls it "confirmed". */
  confirmations: number;
  /** Average block time in milliseconds. */
  blockTimeMs: number;
  /** Block range the first eth_getLogs call tries; halved automatically when the RPC refuses. */
  logChunkSize: number;
  /** Multicall3 contract (same address on almost every EVM chain). */
  multicall3: string;
  /** Wrapped ETH contract. */
  weth: string;
  /** Uniswap V3 SwapRouter02. */
  swapRouter: string;
}

export interface TokenInfo {
  address: string; // lowercase
  symbol: string;
  name: string;
  decimals: number;
}

export const SEPOLIA = "eip155:11155111";
export const MAINNET = "eip155:1";

/** Chain used when nothing else is chosen. Sepolia, so nothing real is at risk while we build. */
export const DEFAULT_CHAIN_ID = SEPOLIA;

export const CHAINS: Record<string, ChainConfig> = {
  [SEPOLIA]: {
    chainId: SEPOLIA,
    numericId: 11155111,
    name: "Sepolia",
    // TODO(rpc-owner): rough public default. Replace with the user's RPC setting (own node / chosen
    // provider / OHTTP relay). The host must also be added to connect-src in tauri.conf.json, where
    // it is currently the placeholder https://YOUR-RPC-HOST, or the webview will refuse the request.
    // Remote RPC goes only through Tor (server/rpcTransport.ts), so these must accept Tor exits and
    // support proof/verification methods (eth_getProof, eth_createAccessList, eth_getBlockReceipts).
    // Probed over Tor on 2026-11-27: ethpandaops and publicnode passed all checks; api.zan.top passed
    // eth_getProof + eth_createAccessList; 0xrpc.io passed eth_getProof + eth_getBlockReceipts;
    // nodies.app disables proof methods on its free plan. SEPOLIA_RPC_URL overrides this list.
    rpcUrl: "https://rpc.sepolia.ethpandaops.io",
    fallbackRpcUrls: [
      "https://ethereum-sepolia-rpc.publicnode.com",
      "https://api.zan.top/eth-sepolia",
      "https://0xrpc.io/sep",
    ],
    confirmations: 3,
    blockTimeMs: 12_000,
    logChunkSize: 5_000, // TODO(rpc-owner): rough value; real limit depends on the provider
    multicall3: "0xca11bde05977b3631167028862be2a173976ca11",
    // TODO(config): verify these two Sepolia addresses against Uniswap's official deployment list.
    weth: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14",
    swapRouter: "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e",
  },
  [MAINNET]: {
    chainId: MAINNET,
    numericId: 1,
    name: "Ethereum",
    // TODO(rpc-owner): rough public default, see the Sepolia note above.
    rpcUrl: "https://ethereum-rpc.publicnode.com",
    confirmations: 12,
    blockTimeMs: 12_000,
    logChunkSize: 2_000,
    multicall3: "0xca11bde05977b3631167028862be2a173976ca11",
    weth: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    swapRouter: "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",
  },
};

// TODO(config): replace the mainnet list with a loader for a public token list, and verify every address
// before mainnet use. Sepolia's list is swap/sepolia.json, the one Rust's signer, policy check and batch
// code embed (signing/policy_check.rs, swap_check.rs, commands/batch.rs): one source, so a token the
// chat knows is a token the signer knows, with the same address and decimals.
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const SepoliaList = z.object({
  chainId: z.literal(11155111),
  tokens: z.array(z.object({ symbol: z.string().min(1), name: z.string().min(1), address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), decimals: z.number().int().min(0).max(36), verified: z.boolean() })),
});

/** The ERC-20s of swap/sepolia.json (native ETH left out), addresses lowercase as TokenInfo requires. */
export function sepoliaTokensFrom(list: unknown): TokenInfo[] {
  return SepoliaList.parse(list)
    .tokens.filter((t) => t.verified && t.address !== ZERO_ADDRESS)
    .map((t) => ({ address: t.address.toLowerCase(), symbol: t.symbol, name: t.name, decimals: t.decimals }));
}

export const TOKEN_LISTS: Record<string, TokenInfo[]> = {
  [SEPOLIA]: sepoliaTokensFrom(sepoliaSwapConfig),
  [MAINNET]: [
    { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", name: "USD Coin", decimals: 6 },
    { address: "0xdac17f958d2ee523a2206206994597c13d831ec7", symbol: "USDT", name: "Tether USD", decimals: 6 },
    { address: "0x6b175474e89094c44da98b954eedeac495271d0f", symbol: "DAI", name: "Dai Stablecoin", decimals: 18 },
    { address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", symbol: "WETH", name: "Wrapped Ether", decimals: 18 },
  ],
};

/** Returns the settings for a CAIP-2 chain id, or throws if the chain isn't supported. */
export function getChain(chainId: string = DEFAULT_CHAIN_ID): ChainConfig {
  const chain = CHAINS[chainId];
  if (!chain) throw new Error(`Unsupported chain '${chainId}'.`);
  return chain;
}

/** Returns the curated token list for a chain (empty if we have none). */
export function getTokenList(chainId: string): TokenInfo[] {
  return TOKEN_LISTS[chainId] ?? [];
}

/** Returns our curated entry for a token address, or undefined if it isn't on the list. */
export function findKnownToken(chainId: string, address: string): TokenInfo | undefined {
  const a = address.toLowerCase();
  return getTokenList(chainId).find((t) => t.address === a);
}
