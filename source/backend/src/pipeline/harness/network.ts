// @pipeline decider
/**
 * The network the user names, from their own words (rules; the tagger misses "mainnet", "arbitrum", "solana").
 * PAWS acts only on Sepolia, so an action on any other named network is refused, never quietly done on Sepolia.
 * "on ethereum" is Sepolia's own chain and passes; "mainnet" does not.
 */

/** Spellings of each network we refuse → the name we say back. */
const NETWORKS: ReadonlyArray<[string, string]> = [
  ["(?:ethereum|eth)\\s+mainnet|mainnet", "Ethereum mainnet"],
  ["base", "Base"],
  ["arbitrum(?:\\s+one)?|arb", "Arbitrum"],
  ["optimism|op\\s+mainnet", "Optimism"],
  ["polygon|matic", "Polygon"],
  ["bsc|bnb(?:\\s+smart)?(?:\\s+chain)?|binance(?:\\s+smart)?\\s+chain", "BNB Chain"],
  ["avalanche|avax", "Avalanche"],
  ["solana", "Solana"],
  ["bitcoin", "Bitcoin"],
  ["tron", "Tron"],
  ["zksync", "zkSync"],
  ["linea", "Linea"],
  ["scroll", "Scroll"],
  ["gnosis", "Gnosis"],
  ["holesky", "Holesky"],
  ["hoodi", "Hoodi"],
  ["goerli", "Goerli"],
];

/** Where a word names a network: "on X", "via the X", "X network/chain/mainnet"; "mainnet" anywhere. "base fee" doesn't. */
const named = (spelling: string) =>
  new RegExp(
    [
      `\\b(?:on|via|over|using|through)\\s+(?:the\\s+)?(?:${spelling})\\b`,
      `\\b(?:${spelling})\\s+(?:network|chain|mainnet|l2)\\b`,
      ...(spelling.includes("mainnet") ? ["\\bmainnet\\b"] : []),
    ].join("|"),
    "i",
  );
const PATTERNS = NETWORKS.map(([spelling, name]) => [named(spelling), name] as const);

const ACTION = /\b(?:send|pay|transfer|bhej\w*|swap|exchange|convert|trade|buy|sell|schedule|balance|holdings?|portfolio)\b/i;

/** The unsupported network an action names, or null (none named, Sepolia / testnet, or no action in the message). */
export function unsupportedNetwork(text: string): string | null {
  if (!ACTION.test(text)) return null;
  return PATTERNS.find(([re]) => re.test(text))?.[1] ?? null;
}

export const unsupportedNetworkText = (name: string): string =>
  `I can only act on the Sepolia test network, and you asked for ${name}. Nothing was prepared. Ask again without the network, or with "on Sepolia".`;
