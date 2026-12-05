// Placeholder data for the UI-only build (values from the Figma prototype). Replace with real wallet data when the backend is wired in.

export interface MockAccount {
  index: number;
  name: string;
  address: string;
  isAgent?: boolean;
  /** Total value in USD, shown in the account dropdown. */
  balanceUsd?: number;
  /** Real accounts: the balance as text ("0.42 ETH"), shown instead of a USD value (no prices yet). */
  balanceLabel?: string;
}

export interface MockWallet {
  /** Backend wallet name for a real wallet; unset for mock wallets. Stays put when the wallet is renamed in the UI. */
  id?: string;
  /** Accounts not known yet: they show after the wallet's PIN is entered. */
  accountsHidden?: boolean;
  /**
   * Its PIN has been entered in this session (or it was the wallet opened at Welcome back /
   * onboarding). Switching to an opened wallet doesn't ask for the PIN again.
   */
  opened?: boolean;
  name: string;
  /** "privateKey": imported from a private key, so it holds exactly one account and can't add more. */
  kind: "mnemonic" | "privateKey";
  accounts: MockAccount[];
}

export interface TokenHolding {
  /** Unique per token + network, e.g. "ETH-Base". */
  id: string;
  symbol: string;
  name: string;
  network: string;
  /** Amount held. Kept as a number so the mock Buy / Swap / Send flows can change it. */
  balance: number;
  /** Real holdings: the exact decimal string from the backend (for Max; `balance` may round). */
  balanceText?: string;
  priceUsd: number;
  /** False for real holdings: there's no price source yet, so no USD value or 24h change is shown. */
  priceKnown?: boolean;
  change24hPct: number;
}

export interface MockNft {
  id: string;
  name: string;
  collection: string;
  /** Colours of the generated art: background, circle, tile. */
  art: { bg: string; circle: string; tile: string };
}

export const mockWallets: MockWallet[] = [
  {
    name: "My Wallet",
    kind: "mnemonic",
    opened: true, // the preview starts in this wallet; switching to Savings asks for its PIN once
    accounts: [
      {
        index: 1,
        name: "Account 1",
        address: "0x71C7656EC7ab88b098defB751B7401B5f6d89A4E",
        balanceUsd: 8420.18,
      },
      {
        index: 2,
        name: "Account 2",
        address: "0x3B2a4c123b1612dd272d1371c17149d43953F01C",
        balanceUsd: 612.4,
      },
    ],
  },
  {
    name: "Savings",
    kind: "privateKey",
    accounts: [
      {
        index: 3,
        name: "Account 3",
        address: "0x5E86b3216fdaeeb975729fae923d5a4fd12aD21B",
        balanceUsd: 1250,
      },
    ],
  },
];

export const mockBalance = { eth: "0.00", usd: 0, change24hPct: 2.4 };

const token = (symbol: string, name: string, network: string, balance: number, priceUsd: number, change24hPct: number): TokenHolding => ({
  id: `${symbol}-${network}`,
  symbol,
  name,
  network,
  balance,
  priceUsd,
  change24hPct,
});

/**
 * First five are the Figma rows; the rest are extra mock holdings so Swap / Send have plenty to try.
 * TODO(backend): remove these mock holdings once balances come from the backend.
 */
export const mockTokens: TokenHolding[] = [
  token("ETH", "Ethereum", "Ethereum", 1.8, 3435.41, 2.4),
  token("USDC", "USD Coin", "Ethereum", 1200, 1, 0),
  token("ETH", "Ether", "Base", 0.2271, 3435.41, 2.4),
  token("ARB", "Arbitrum", "Arbitrum", 400, 0.42, -1.2),
  token("OP", "Optimism", "Optimism", 120, 0.737, 3.6),
  token("WBTC", "Wrapped Bitcoin", "Ethereum", 0.042, 97250, 1.1),
  token("LINK", "Chainlink", "Ethereum", 25, 18.4, -0.8),
  token("UNI", "Uniswap", "Ethereum", 40, 9.85, 4.2),
  token("USDC", "USD Coin", "Arbitrum", 350, 1, 0),
  token("ETH", "Ether", "Arbitrum", 0.15, 3435.41, 2.4),
  token("USDT", "Tether", "Optimism", 500, 1, 0),
  token("ZK", "zkSync", "zkSync Era", 900, 0.19, -2.3),
  token("USDC", "USD Coin", "Base", 75, 1, 0),
  token("ETH", "Ether", "Optimism", 0.4, 3435.41, 2.4),
  token("LINK", "Chainlink", "Arbitrum", 12, 18.4, -0.8),
  token("AAVE", "Aave", "Ethereum", 3.2, 172.6, 5.1),
  token("PEPE", "Pepe", "Ethereum", 25000000, 0.0000112, -6.4),
  // Held but empty: shows in the Swap / Send pickers, appears on the home list once you swap into it.
  token("DAI", "Dai", "Ethereum", 0, 1.00123, 0),
];

/**
 * Tokens offered on the Buy screen (Figma "Popular"). Ids match mockTokens where you already hold them.
 * TODO(backend): replace with the provider's supported tokens once Buy is wired up.
 */
export const buyableTokens: TokenHolding[] = [
  token("ETH", "Ethereum", "Ethereum", 0, 3435.41, 2.4),
  token("USDC", "USD Coin", "Ethereum", 0, 1, 0),
  token("WBTC", "Wrapped Bitcoin", "Ethereum", 0, 97250, 1.1),
  token("LINK", "Chainlink", "Ethereum", 0, 18.4, -0.8),
];

const purple = "#4a3f8d";
const lavender = "#e6e4f6";
const cream = "#f7ede3";
const red = "#c4492f";
const green = "#2f7d5b";

export const mockNfts: MockNft[] = [
  {
    id: "paw-print-12",
    name: "Paw Print #12",
    collection: "PAWS collection",
    art: { bg: lavender, circle: purple, tile: red },
  },
  {
    id: "sunset-cat-4",
    name: "Sunset Cat #4",
    collection: "PAWS collection",
    art: { bg: cream, circle: red, tile: lavender },
  },
  {
    id: "block-9",
    name: "Block 9",
    collection: "PAWS collection",
    art: { bg: purple, circle: lavender, tile: green },
  },
  {
    id: "orbit-77",
    name: "Orbit #77",
    collection: "PAWS collection",
    art: { bg: lavender, circle: green, tile: purple },
  },
  {
    id: "mint-leaf",
    name: "Mint Leaf",
    collection: "PAWS collection",
    art: { bg: cream, circle: green, tile: red },
  },
  {
    id: "night-owl-3",
    name: "Night Owl #3",
    collection: "PAWS collection",
    art: { bg: purple, circle: lavender, tile: "#d9d6f2" },
  },
];
