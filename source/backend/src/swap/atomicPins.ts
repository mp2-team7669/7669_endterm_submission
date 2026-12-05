// @pipeline sign
/**
 * Reviewed Sepolia deployments an atomic swap may touch (goal 261203-swap-any-account): per listed
 * ERC-20 its runtime code hash (and, for a proxy, the implementation slot, address and code hash)
 * and a raw-unit ceiling; per atomic router and the delegator, the code hash. Written by
 * `scripts/atomic-pins.ts` from verified reads and reviewed by a person before commit. `readPins`
 * is the one way they are read, for the script and for the checks at prepare and broadcast.
 */
import { getAddress, keccak256, type Address, type Hex } from "viem";
import { z } from "zod";
import type { RpcClient } from "../chain/rpc";
import pinsFile from "./atomicPins.json";

const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((a) => getAddress(a));
const contract = z.object({ name: z.string().min(1), address: addr, codeHash: hash }).strict();
const proxy = z.object({ slot: hash, implementation: addr, codeHash: hash }).strict();
const token = contract.extend({ proxy: proxy.nullable(), maxRaw: z.string().regex(/^[1-9][0-9]{0,77}$/) }).strict();
export const pinsSchema = z
  .object({
    chainId: z.literal(11155111),
    block: z.string().regex(/^0x[0-9a-f]+$/),
    tokens: z.array(token),
    contracts: z.array(contract),
  })
  .strict();
export type Pins = z.infer<typeof pinsSchema>;

/** Venues an atomic swap may use; Rust's `ATOMIC_VENUES` (signing/atomic_swap.rs) is the same list. */
export const ATOMIC_VENUE_IDS = ["uniswap_v3", "uniswap_v2", "sushiswap_v2"] as const;

/** Proxy implementation slots looked for on a token: EIP-1967, then ZeppelinOS (Circle's FiatTokenProxy). */
export const IMPLEMENTATION_SLOTS = [
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3",
] as const;

/** Malformed pins refuse every atomic swap, never fall back. */
export const PINS: Pins | null = (() => {
  const parsed = pinsSchema.safeParse(pinsFile);
  return parsed.success ? parsed.data : null;
})();


/** What the chain holds at `tag` for a token: its code hash and, if a slot is set, that implementation. */
export interface ObservedToken {
  address: Address;
  codeHash: Hex;
  proxy: { slot: Hex; implementation: Address; codeHash: Hex } | null;
}

const slotAddress = (word: Hex): Address | null => (BigInt(word) === 0n ? null : getAddress(`0x${word.slice(-40)}`));

export async function readToken(rpc: RpcClient, address: Address, tag: string): Promise<ObservedToken> {
  const [code, ...slots] = await Promise.all([
    rpc.request<Hex>("eth_getCode", [address, tag]),
    ...IMPLEMENTATION_SLOTS.map((slot) => rpc.request<Hex>("eth_getStorageAt", [address, slot, tag])),
  ]);
  const found = IMPLEMENTATION_SLOTS.flatMap((slot, i) => {
    const implementation = slotAddress(slots[i]!);
    return implementation ? [{ slot, implementation }] : [];
  });
  if (found.length > 1) throw new Error(`${address} sets more than one implementation slot.`);
  const impl = found[0];
  return {
    address,
    codeHash: keccak256(code),
    proxy: impl ? { ...impl, codeHash: keccak256(await rpc.request<Hex>("eth_getCode", [impl.implementation, tag])) } : null,
  };
}

export async function readCodeHash(rpc: RpcClient, address: Address, tag: string): Promise<Hex> {
  return keccak256(await rpc.request<Hex>("eth_getCode", [address, tag]));
}

/**
 * Every token and contract the swap touches must match its pin at `tag`: code, proxy slot,
 * implementation and its code. An unpinned address refuses.
 */
export async function checkPins(
  rpc: RpcClient,
  tag: string,
  tokens: readonly Address[],
  contracts: readonly Address[],
  reject: (message: string) => Error,
  pins: Pins | null = PINS,
): Promise<void> {
  if (!pins) throw reject("The reviewed contract pins could not be read. Atomic swaps are off.");
  await Promise.all([
    ...tokens.map(async (a) => {
      const pin = pins.tokens.find((t) => t.address === getAddress(a));
      if (!pin) throw reject(`${a} has no reviewed pin.`);
      const seen = await readToken(rpc, pin.address, tag);
      const same =
        seen.codeHash === pin.codeHash &&
        seen.proxy?.slot === pin.proxy?.slot &&
        seen.proxy?.implementation === pin.proxy?.implementation &&
        seen.proxy?.codeHash === pin.proxy?.codeHash;
      if (!same) throw reject(`The ${pin.name} contract does not match the reviewed Sepolia deployment.`);
    }),
    ...contracts.map(async (a) => {
      const pin = pins.contracts.find((c) => c.address === getAddress(a));
      if (!pin) throw reject(`${a} has no reviewed pin.`);
      if ((await readCodeHash(rpc, pin.address, tag)) !== pin.codeHash) throw reject(`The ${pin.name} code does not match the reviewed Sepolia deployment.`);
    }),
  ]);
}
