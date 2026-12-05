import { networks } from "./images";

/**
 * Networks by CAIP-2 chain id, as stored in the local database (`chain_id TEXT`, e.g. "eip155:1";
 * see src-tauri/schema/001_local_storage.sql).
 */
export const chains = [
  { id: "eip155:1", name: "Ethereum", network: "ethereum" },
  { id: "eip155:42161", name: "Arbitrum", network: "arbitrum" },
  { id: "eip155:10", name: "Optimism", network: "optimism" },
  { id: "eip155:8453", name: "Base", network: "base" },
  { id: "eip155:324", name: "zkSync Era", network: "zksync" },
  { id: "eip155:59144", name: "Linea", network: "linea" },
  { id: "eip155:534352", name: "Scroll", network: "scroll" },
] as const;

export type ChainId = `eip155:${number}`;

export const chainName = (id: string) => chains.find((c) => c.id === id)?.name ?? id;

export const chainLogo = (id: string) => {
  const chain = chains.find((c) => c.id === id);
  return chain ? networks.find((n) => n.id === chain.network)?.logo : undefined;
};

const EXPLORERS: Record<string, string> = {
  "eip155:11155111": "https://sepolia.etherscan.io/tx/",
  "eip155:1": "https://etherscan.io/tx/",
};

export const explorerTxUrl = (chainId: string, hash: string): string | null => {
  const base = EXPLORERS[chainId];
  return base && hash ? `${base}${hash}` : null;
};
