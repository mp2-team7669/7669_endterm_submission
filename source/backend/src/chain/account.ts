/**
 * Turns "which account?" into a plain address.
 *
 * Callers may pass either an address or a wallet name/id. Platform.wallet.getAccounts() looks up
 * the address using the Rust wallet core in the app or the platform mock in tests.
 */
import type { Platform } from "../platform/types";
import { isAddress, normalizeAddress } from "./encoding";

/**
 * Returns the lowercase address for an address or wallet name/id on the given chain.
 *
 * The wallet core uses one EVM key for every EVM chain, so if there is no account tagged with exactly this
 * chain id, the wallet's first "eip155:*" account is used.
 */
export async function resolveAddress(
  platform: Pick<Platform, "wallet">,
  walletOrAddress: string,
  chainId: string,
): Promise<string> {
  if (isAddress(walletOrAddress)) return normalizeAddress(walletOrAddress);
  const accounts = await platform.wallet.getAccounts(walletOrAddress);
  const match = accounts.find((a) => a.chainId === chainId) ?? accounts.find((a) => a.chainId.startsWith("eip155:"));
  if (!match) throw new Error(`Wallet '${walletOrAddress}' has no EVM account.`);
  return normalizeAddress(match.address);
}
