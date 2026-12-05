// @pipeline verified-reads
/**
 * eth_call on our own EVM, against state loaded only by proof (state.ts) at a header the consensus
 * client verified. The RPC's access list (and the misses remembered from earlier runs) only say what to
 * fetch up front, in one batch; anything they leave out is fetched by proof when the EVM touches it, so
 * a trimmed or edited access list can make a call slower, never wrong.
 */
import { Common, Hardfork, Sepolia } from "@ethereumjs/common";
import { createBlock } from "@ethereumjs/block";
import { createEVM } from "@ethereumjs/evm";
import { createAddressFromString } from "@ethereumjs/util";
import { bytesToHex, getAddress, hexToBigInt, hexToBytes, type Hex } from "viem";
import { z } from "zod";
import { type Recall, recallKey } from "./recall";
import { type BlockStore, type CodeCache, DEFAULT_STATE_LIMITS, LimitError, ProvenState, type StateLimits } from "./state";

/** The header fields the EVM needs, from a header the consensus client verified. */
export interface VerifiedHeader {
  number: bigint;
  hash: Hex;
  stateRoot: Hex;
  transactionsRoot: Hex;
  receiptsRoot: Hex;
  timestamp: bigint;
  gasLimit: bigint;
  baseFeePerGas: bigint;
  miner: Hex;
  mixHash: Hex;
  hardfork: Hardfork;
}

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/).transform((v): Hex => `0x${v.slice(2)}`);
/** Every field a Sepolia header may carry today; a header with any other field is from a fork we don't know. */
const KNOWN_HEADER_FIELDS = new Set([
  "parentHash", "sha3Uncles", "miner", "stateRoot", "transactionsRoot", "receiptsRoot", "logsBloom", "difficulty",
  "number", "gasLimit", "gasUsed", "timestamp", "extraData", "mixHash", "nonce", "baseFeePerGas", "withdrawalsRoot",
  "blobGasUsed", "excessBlobGas", "parentBeaconBlockRoot", "requestsHash", "blockAccessListHash", "slotNumber",
  // block-level fields around the header
  "hash", "size", "totalDifficulty", "transactions", "uncles", "withdrawals",
]);
const headerSchema = z.looseObject({
  number: hex, hash: hex, stateRoot: hex, transactionsRoot: hex, receiptsRoot: hex, timestamp: hex, gasLimit: hex, baseFeePerGas: hex, miner: hex, mixHash: hex,
});

/** The verified header for the EVM; refuses a header from a fork this EVM doesn't know. */
export function toVerifiedHeader(raw: unknown): VerifiedHeader {
  const h = headerSchema.parse(raw);
  const unknown = Object.keys(h).filter((k) => !KNOWN_HEADER_FIELDS.has(k));
  if (unknown.length) throw new Error("The block is from a fork this wallet's EVM doesn't know yet.");
  return {
    number: hexToBigInt(h.number),
    hash: h.hash,
    stateRoot: h.stateRoot,
    timestamp: hexToBigInt(h.timestamp),
    gasLimit: hexToBigInt(h.gasLimit),
    baseFeePerGas: hexToBigInt(h.baseFeePerGas),
    miner: h.miner,
    mixHash: h.mixHash,
    transactionsRoot: h.transactionsRoot,
    receiptsRoot: h.receiptsRoot,
    // Amsterdam headers carry blockAccessListHash and slotNumber; EthereumJS 10.1 doesn't schedule it for Sepolia.
    hardfork: "slotNumber" in h || "blockAccessListHash" in h ? Hardfork.Amsterdam : forkAt(hexToBigInt(h.number), hexToBigInt(h.timestamp)),
  };
}

function forkAt(blockNumber: bigint, timestamp: bigint): Hardfork {
  const c = new Common({ chain: Sepolia });
  c.setHardforkBy({ blockNumber, timestamp });
  const name = c.hardfork();
  const fork = Object.values(Hardfork).find((h) => h === name);
  if (!fork) throw new Error("The block is from a fork this wallet's EVM doesn't know yet.");
  return fork;
}

export interface CallRequest {
  /**
   * Accounts simulated as if delegated (EIP-7702): address → `0xef0100 || delegate`. Nothing else
   * can be overridden; everything else is proven.
   */
  delegations?: ReadonlyMap<string, Hex>;
  from?: Hex;
  to: Hex;
  data?: Hex;
  value?: bigint;
  gas?: bigint;
}
export interface CallLimits extends StateLimits {
  /** Gas for one call, whatever the caller asks. */
  gas: bigint;
  /** Access-list entries prefetched. */
  prefetch: number;
  /** Wall clock for one call, proofs included. */
  ms: number;
}
/** Gas up to a block's limit (a swap quote batch with two-hop routes and price-impact references runs
 * to ~5M); the work one call can make the wallet do is bounded by the account, slot and time limits. */
const DEFAULT_CALL_LIMITS: CallLimits = { ...DEFAULT_STATE_LIMITS, gas: 30_000_000n, prefetch: 64, ms: 20_000 };

/** Where proofs come from: single or batched eth_getProof / eth_getCode, and the RPC's access list (a hint). */
export interface ProofProvider {
  batch(calls: { method: "eth_getProof" | "eth_getCode" | "eth_getBlockByNumber" | "eth_getBlockByHash" | "eth_getBlockReceipts"; params: unknown[] }[]): Promise<unknown[]>;
  /** The RPC's access list for the call (unchecked: only a hint). */
  accessList(call: { from: Hex; to: Hex; data: Hex; value: Hex }, block: Hex): Promise<unknown>;
}

export interface CallDeps {
  proofs: ProofProvider;
  codeCache: CodeCache;
  /** What each kind of call touched last time (recall.ts). */
  recall: Recall;
  /** Addresses whose calls may be remembered on disk (listed contracts and tokens). */
  publicAddresses?: ReadonlySet<string>;
  /** What is already proven at this block (shared across calls at the same state root). */
  store?: BlockStore;
  limits?: CallLimits;
}

export interface CallResult {
  returnData: Hex;
  reverted: boolean;
  gasUsed: bigint;
  loads: ProvenState["loads"];
}

const ZERO = "0x0000000000000000000000000000000000000000";
/** An EIP-7702 delegation marker: 0xef0100 followed by the delegate's address. */
export const DELEGATION_MARKER = /^0xef0100[0-9a-fA-F]{40}$/;
const accessListSchema = z.array(z.object({ address: hex, storageKeys: z.array(hex).default([]) }));

export async function verifiedCall(header: VerifiedHeader, call: CallRequest, deps: CallDeps): Promise<CallResult> {
  const limits = deps.limits ?? DEFAULT_CALL_LIMITS;
  const common = new Common({ chain: Sepolia, hardfork: header.hardfork });
  const proofs = deps.proofs;
  const state = new ProvenState(header, common, {
    getProof: async (address, slots, block) => (await proofs.batch([{ method: "eth_getProof", params: [address, slots, block] }]))[0],
    getCode: async (address, block) => hex.parse((await proofs.batch([{ method: "eth_getCode", params: [address, block] }]))[0]),
  }, deps.codeCache, limits, deps.store);
  if (call.delegations) {
    for (const code of call.delegations.values()) {
      if (!DELEGATION_MARKER.test(code)) throw new Error("Only an EIP-7702 delegation can be simulated.");
    }
    state.codeOverrides = new Map([...call.delegations].map(([a, code]) => [a.toLowerCase(), hexToBytes(code)]));
  }
  const from = call.from ?? ZERO;
  const data = call.data ?? "0x";
  const { key, addresses } = recallKey({ from, to: call.to, data });

  const run = async (): Promise<CallResult> => {
    // 1. Prefetch in one batch of proofs: what this kind of call touched last time, or else the RPC's
    //    access list (one more round trip). The caller and the target always join. Whatever is already
    //    proven at this block is skipped. Then one batch for code not cached yet.
    let hint = deps.recall.get(key);
    if (!hint) {
      try {
        const list = accessListSchema.parse(await proofs.accessList({ from, to: call.to, data, value: `0x${(call.value ?? 0n).toString(16)}` }, state.block));
        hint = new Map(list.map((e) => [e.address.toLowerCase(), e.storageKeys]));
      } catch {
        // no hint: everything is fetched as the EVM touches it
      }
    }
    const wanted = new Map<string, Set<Hex>>();
    for (const [address, slots] of [[from, []], [call.to, []], ...(hint ?? [])] as const) {
      const key = getAddress(address);
      const set = wanted.get(key) ?? new Set<Hex>();
      slots.forEach((s) => set.add(s));
      wanted.set(key, set);
    }
    const all = [...wanted.keys()].slice(0, limits.prefetch);
    const missing = all
      .map((address): [string, Hex[]] => [address, [...(wanted.get(address) ?? [])].filter((s) => !state.has(address, s))])
      .filter(([address, slots]) => !state.has(address) || slots.length > 0);
    if (missing.length) {
      const answers = await proofs.batch(missing.map(([address, slots]) => ({ method: "eth_getProof", params: [address, slots, state.block] })));
      for (const [i, [address]] of missing.entries()) await state.accept(getAddress(address), answers[i]);
    }
    const code = state.codeWanted(all);
    if (code.length) {
      const bodies = await proofs.batch(code.map((c) => ({ method: "eth_getCode", params: [getAddress(c.address), state.block] })));
      code.forEach((c, i) => state.acceptCode(c.codeHash, hex.parse(bodies[i])));
    }
  // 2. Run.
    const evm = await createEVM({ common, stateManager: state });
    const block = createBlock(
      { header: { number: header.number, timestamp: header.timestamp, gasLimit: header.gasLimit, baseFeePerGas: header.baseFeePerGas, coinbase: header.miner, mixHash: header.mixHash, difficulty: 0n } },
      { common, skipConsensusFormatValidation: true },
    );
    const gas = call.gas !== undefined && call.gas < limits.gas ? call.gas : limits.gas;
    const r = await evm.runCall({
      caller: createAddressFromString(from),
      to: createAddressFromString(call.to),
      data: hexToBytes(data),
      value: call.value ?? 0n,
      gasLimit: gas,
      skipBalance: (call.value ?? 0n) === 0n,
      block,
    });
    const error = r.execResult.exceptionError;
    if (error && error.error !== "revert") throw new Error(`The call failed in the EVM (${error.error}).`);
    const publicCall = addresses.every((a) => deps.publicAddresses?.has(a) ?? false);
    deps.recall.remember(key, publicCall, state.touched);
    return { returnData: bytesToHex(r.execResult.returnValue), reverted: !!error, gasUsed: r.execResult.executionGasUsed, loads: state.loads };
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LimitError("The verified call took too long.")), limits.ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
