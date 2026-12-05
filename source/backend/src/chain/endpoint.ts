/**
 * Explicit RPC endpoints for the CLI send / balance / tx-status commands.
 *
 * Unlike chain/config.ts (whose `rpcUrl` is a rough public default for the reading pipeline), this
 * file never falls back to a public RPC: the user must configure the endpoint, e.g.
 * SEPOLIA_RPC_URL. Remote endpoints must use https so fee data, nonces and the chain id can't be
 * altered in transit; plain http is accepted only for a node on this machine (anvil, helios).
 *
 * RPC URLs often carry an API key in the path (…/v3/<key>) or query (?apikey=…). Only the redacted
 * form (`display`) may be printed, and error text is passed through redactSecrets() first.
 */
import { getChain, SEPOLIA, type ChainConfig } from "./config";
import { fromQuantity } from "./encoding";
import type { RpcClient } from "./rpc";

/** Networks the send pipeline supports, keyed by the CLI's --network name. Sepolia only for now. */
export const SUPPORTED_NETWORKS: Record<string, { chainId: string; rpcEnvVar: string }> = {
  sepolia: { chainId: SEPOLIA, rpcEnvVar: "SEPOLIA_RPC_URL" },
};

export interface RpcEndpoint {
  /** Full URL, including any credentials. Pass it to the RPC client only; never print it. */
  url: string;
  /** Safe to print: scheme and host only. */
  display: string;
}

/** The RPC answered with a different chain than the one we are about to sign or send for. */
export class WrongChainError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: bigint,
  ) {
    super(`The RPC endpoint is on chain ${actual}, not the expected chain ${expected}.`);
    this.name = "WrongChainError";
  }
}

/** --network name -> chain settings. Throws for anything not in SUPPORTED_NETWORKS. */
export function resolveNetwork(name = "sepolia"): ChainConfig {
  const network = SUPPORTED_NETWORKS[name.trim().toLowerCase()];
  if (!network) {
    throw new Error(`Unsupported network '${name}'. Supported: ${Object.keys(SUPPORTED_NETWORKS).join(", ")}.`);
  }
  return getChain(network.chainId);
}

/** True when the chain is one the send pipeline supports. */
export function isSupportedChain(chain: ChainConfig): boolean {
  return Object.values(SUPPORTED_NETWORKS).some((n) => n.chainId === chain.chainId);
}

function rpcEnvVarFor(chain: ChainConfig): string {
  const network = Object.values(SUPPORTED_NETWORKS).find((n) => n.chainId === chain.chainId);
  if (!network) throw new Error(`Network ${chain.name} is not supported for sending.`);
  return network.rpcEnvVar;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

/**
 * Reads the endpoint for `chain` from `env` (pass process.env). Throws when it is missing, is not a
 * URL, or is plain http to another machine. The URL itself is never echoed in an error.
 */
export function resolveRpcEndpoint(chain: ChainConfig, env: Record<string, string | undefined>): RpcEndpoint {
  const name = rpcEnvVarFor(chain);
  const raw = env[name]?.trim();
  if (!raw) {
    throw new Error(`${name} is not set. Set it to your ${chain.name} RPC endpoint; PAWS does not fall back to a public RPC.`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${name} must be an https:// URL.`);
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    throw new Error(`${name} must use https:// (plain http is accepted only for a node on this machine).`);
  }
  return { url: raw, display: redactRpcUrl(raw) };
}

/** "https://user:pass@host/v3/KEY?apikey=X" -> "https://host/…". Never returns credentials. */
export function redactRpcUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const hasMore = (url.pathname && url.pathname !== "/") || url.search || url.hash || url.username || url.password;
    return `${url.protocol}//${url.host}${hasMore ? "/…" : ""}`;
  } catch {
    return "[invalid RPC URL]";
  }
}

/**
 * Removes the endpoint's secret parts (full URL, user/password, path segments and query values of
 * 6+ characters) from text before it is printed, e.g. an error message from the transport.
 */
export function redactSecrets(text: string, rawUrl: string): string {
  const secrets = new Set<string>([rawUrl]);
  try {
    const url = new URL(rawUrl);
    secrets.add(url.href);
    if (url.username) secrets.add(url.username);
    if (url.password) secrets.add(url.password);
    for (const part of url.pathname.split("/")) if (part.length >= 6) secrets.add(part);
    for (const value of url.searchParams.values()) if (value.length >= 6) secrets.add(value);
  } catch {
    // not a URL: only the raw string is removed
  }
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join("[redacted]");
  return out;
}

/** Asks the node for its chain id and throws WrongChainError unless it is `chain`. */
export async function assertRpcChain(rpc: RpcClient, chain: ChainConfig): Promise<void> {
  const actual = fromQuantity(await rpc.request<string>("eth_chainId"));
  if (actual !== BigInt(chain.numericId)) throw new WrongChainError(chain.numericId, actual);
}
