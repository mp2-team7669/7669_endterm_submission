// @pipeline sign
/**
 * MetaMask's EIP-7702 batch delegator (delegation-framework v1.3.0, `EIP7702StatelessDeleGatorImpl`;
 * Rust: signing/batch_decode.rs DELEGATOR). A PAWS account is delegated to it by its first batch.
 */
import type { Address } from "viem";

export const DELEGATOR: Address = "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B";
/** An account's code once it is delegated to the delegator (the EIP-7702 marker). */
export const DELEGATED_CODE = `0xef0100${DELEGATOR.slice(2).toLowerCase()}` as const;

/**
 * Whether an address's code is that of a plain account: no code, or delegated to the batch delegator
 * (another PAWS account after its first batch, whose receive() only takes the ETH). Any other code,
 * another EIP-7702 delegation included, is a contract. Browser-safe.
 */
export function isPlainAccount(code: string): boolean {
  const c = code.toLowerCase();
  return c === "" || /^0x0*$/.test(c) || c === DELEGATED_CODE;
}
