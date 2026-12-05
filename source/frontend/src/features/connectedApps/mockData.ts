// Placeholder data for the UI-only Connected apps screen (Figma "Connected apps"). Only Uniswap for now.
import { appLogos } from "@/lib/images";

export interface ConnectedApp {
  id: string;
  name: string;
  url: string;
  /** Logo image URL (square; shown in a circle). */
  logo: string;
  connected: boolean;
  network: string;
  connectedSince: string;
  permissions: string[];
}

export const appNetworks = ["Sepolia", "Ethereum mainnet", "Arbitrum", "Optimism", "Base", "zkSync Era", "Linea", "Scroll"] as const;

// TODO(backend): remove once connected apps (WalletConnect sessions) come from the backend.
export const mockConnectedApps: ConnectedApp[] = [
  {
    id: "uniswap",
    name: "Uniswap",
    url: "https://app.uniswap.org",
    logo: appLogos.uniswap,
    connected: true,
    network: "Sepolia",
    connectedSince: "12 Oct 2026",
    permissions: ["See your address and balance", "Ask you to approve transactions"],
  },
  {
    id: "sushiswap",
    name: "SushiSwap",
    url: "https://www.sushi.com/swap",
    logo: appLogos.sushiswap,
    connected: true,
    network: "Sepolia",
    connectedSince: "27 Nov 2026",
    permissions: ["See your address and balance", "Ask you to approve transactions"],
  },
  {
    id: "pancakeswap",
    name: "PancakeSwap",
    url: "https://pancakeswap.finance/swap",
    logo: appLogos.pancakeswap,
    connected: true,
    network: "Sepolia",
    connectedSince: "27 Nov 2026",
    permissions: ["See your address and balance", "Ask you to approve transactions"],
  },
];

/** Mittens' starter prompts on this screen (Figma). */
export const connectedAppsPrompts = ["Explain this setting", "Can connected apps access my funds?", "Is it safe to connect to this app?", "What can a connected app do?", "How do I disconnect an app?", "Which network should Uniswap use?"];
