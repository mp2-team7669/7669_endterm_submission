// Networks shown on the Networks screen (Figma "Networks"). PAWS runs on Sepolia only for now, so
// Sepolia is the active network and Ethereum mainnet is listed but can't be switched to yet.
import { networks as networkLogos } from "@/lib/images";

export interface NetworkOption {
  id: "ethereum" | "sepolia";
  name: string;
  /** CAIP-2 id, as the backend uses it. */
  chainId: string;
  numericId: number;
  testnet: boolean;
  logo: string;
  /** False: listed, but switching to it isn't supported yet. */
  available: boolean;
}

const ethLogo = networkLogos.find((n) => n.id === "ethereum")!.logo;

export const networkOptions: NetworkOption[] = [
  { id: "ethereum", name: "Ethereum", chainId: "eip155:1", numericId: 1, testnet: false, logo: ethLogo, available: false },
  { id: "sepolia", name: "Sepolia", chainId: "eip155:11155111", numericId: 11155111, testnet: true, logo: ethLogo, available: true },
];

/** The network everything runs on today. */
export const ACTIVE_NETWORK_ID: NetworkOption["id"] = "sepolia";

/** Mittens' prompts on this screen (Figma). */
export const networksPrompts = ["Explain this setting", "Which network is cheapest?", "What is a test network?", "How do I switch networks?", "Do different networks have different fees?", "Can I use the same wallet across networks?"];
