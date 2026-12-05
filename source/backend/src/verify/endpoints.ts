// @pipeline verified-reads
/**
 * Where verified reads get their data. None is trusted: the beacon APIs' light-client updates are
 * checked against the sync committee, and every execution answer against a verified state root. They
 * are fixed here, reached only through Tor, and on the bridge's allow-list (server/bridge.ts).
 */
export const VERIFY_ENDPOINTS = {
  /**
   * Execution RPCs with eth_getProof and eth_createAccessList, in order of preference (probed over Tor
   * 2026-11-26; publicnode added 2026-12-03 after ethpandaops and onfinality both answered HTTP 429).
   */
  rpcs: [
    "https://ethereum-sepolia-rpc.publicnode.com",
    "https://rpc.sepolia.ethpandaops.io",
    "https://eth-sepolia.api.onfinality.io/public",
  ],
  /** Beacon API with light-client updates (ChainSafe Lodestar). */
  beacon: ["https://lodestar-sepolia.chainsafe.io"],
  /** Two independent beacon APIs that must agree on the finalized root before the first sync. */
  anchorSources: ["https://lodestar-sepolia.chainsafe.io", "https://ethereum-sepolia-beacon-api.publicnode.com"],
} as const;

export const VERIFY_HOSTS: ReadonlySet<string> = new Set(
  [...VERIFY_ENDPOINTS.rpcs, ...VERIFY_ENDPOINTS.beacon, ...VERIFY_ENDPOINTS.anchorSources].map((u) => new URL(u).hostname),
);
