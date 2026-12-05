/**
 * RPC modes (as in swap_test):
 *   SEPOLIA  public Sepolia RPC (SEPOLIA_RPC_URL overrides)
 *   HELIOS   helios light client on 127.0.0.1:8546 (trustless, follows Sepolia)
 *   LOCAL    anvil on 127.0.0.1:8545 (offline; fork Sepolia so the DEX contracts exist)
 */
import { createPublicClient, fallback, http, type PublicClient } from "viem";
import { sepolia } from "viem/chains";
import { getChain, SEPOLIA } from "../chain";

export type RpcMode = "SEPOLIA" | "HELIOS" | "LOCAL";
export const RPC_MODES: RpcMode[] = ["SEPOLIA", "HELIOS", "LOCAL"];

/** Ordered RPC URLs for `mode`. When `SEPOLIA_RPC_URL` is set, it is used exclusively. */
export function rpcUrls(mode: RpcMode, env: NodeJS.ProcessEnv = process.env): string[] {
  if (mode === "HELIOS") return [env.HELIOS_RPC_URL ?? "http://127.0.0.1:8546"];
  if (mode === "LOCAL") return [env.LOCAL_RPC_URL ?? "http://127.0.0.1:8545"];
  if (env.SEPOLIA_RPC_URL) return [env.SEPOLIA_RPC_URL];
  const chain = getChain(SEPOLIA);
  return [chain.rpcUrl, ...(chain.fallbackRpcUrls ?? [])];
}

export function rpcUrl(mode: RpcMode, env: NodeJS.ProcessEnv = process.env): string {
  return rpcUrls(mode, env)[0]!;
}

export const EXPLORER = "https://sepolia.etherscan.io";

/**
 * `fetchFn` is how requests travel and is required: the Tor transport (server/rpcTransport.ts), the
 * only way remote RPC leaves PAWS. viem's global-fetch default is never used.
 */
export function makeClient(mode: RpcMode, opts: { fetchFn: typeof fetch }): PublicClient {
  const urls = rpcUrls(mode);
  const transports = urls.map((url) => http(url, { timeout: 10_000, retryCount: 1, fetchFn: opts.fetchFn }));
  const transport = transports.length === 1 ? transports[0]! : fallback(transports);
  return createPublicClient({ chain: sepolia, transport }) as PublicClient;
}
