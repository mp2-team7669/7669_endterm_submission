/**
 * Test doubles for the transfer tests. Nothing here touches the network or a real wallet.
 *
 * createMockRpc: scripted fake RpcClient. Each JSON-RPC method maps to a value or a function of the
 * params; a function may throw (or return an Error) to simulate a node/transport failure. Every call
 * is logged for assertions.
 */
import { keccak256, parseGwei, type Hex } from "viem";
import { RpcError, type RpcClient } from "../src/chain/rpc";

export type Handler = unknown | ((params: unknown[]) => unknown);

export interface MockRpc extends RpcClient {
  calls: { method: string; params: unknown[] }[];
  handlers: Record<string, Handler>;
  count(method: string): number;
}

export function createMockRpc(handlers: Record<string, Handler>): MockRpc {
  const calls: MockRpc["calls"] = [];
  const mock: MockRpc = {
    calls,
    handlers,
    count: (method) => calls.filter((c) => c.method === method).length,
    async request<T>(method: string, params: unknown[] = []): Promise<T> {
      calls.push({ method, params });
      if (!(method in mock.handlers)) throw new RpcError(`mock: unexpected method ${method}`, -32601);
      const h = mock.handlers[method];
      const v = typeof h === "function" ? await (h as (p: unknown[]) => unknown)(params) : h;
      if (v instanceof Error) throw v;
      return v as T;
    },
  };
  return mock;
}

export const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
export const blockHash = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
export const SEPOLIA_CHAIN_HEX = "0xaa36a7";

export interface ChainState {
  balance: bigint;
  nonce: number;
  pendingNonce: number;
  baseFee: bigint;
  nextBaseFee: bigint;
  nodeTip: bigint | null;
  rewards: bigint[];
  estimate: bigint;
  code: string;
  head: bigint;
}

export const DEFAULT_STATE: ChainState = {
  balance: 10n ** 18n, // 1 ETH
  nonce: 7,
  pendingNonce: 7,
  baseFee: parseGwei("1"),
  nextBaseFee: parseGwei("1.1"),
  nodeTip: parseGwei("1.5"),
  rewards: Array.from({ length: 10 }, () => parseGwei("1")),
  estimate: 21_000n,
  code: "0x",
  head: 1_000n,
};

/** Handlers for a healthy Sepolia node holding `state`; override any method in the result. */
export function sepoliaHandlers(overrides: Partial<ChainState> = {}): Record<string, Handler> {
  const s = { ...DEFAULT_STATE, ...overrides };
  return {
    eth_chainId: SEPOLIA_CHAIN_HEX,
    eth_blockNumber: () => hex(s.head),
    eth_getBlockByNumber: ([tag]: unknown[]) => {
      if (tag === "finalized") return { number: hex(s.head - 64n), hash: blockHash(s.head - 64n) };
      const n = tag === "latest" ? s.head : BigInt(tag as string);
      return { number: hex(n), hash: blockHash(n), baseFeePerGas: hex(s.baseFee) };
    },
    eth_getBalance: () => hex(s.balance),
    eth_getTransactionCount: ([, tag]: unknown[]) => hex(tag === "pending" ? s.pendingNonce : s.nonce),
    eth_getCode: () => s.code,
    eth_feeHistory: () => ({
      oldestBlock: hex(s.head - 9n),
      baseFeePerGas: [...Array.from({ length: 10 }, () => hex(s.baseFee)), hex(s.nextBaseFee)],
      reward: s.rewards.map((r) => [hex(r)]),
      gasUsedRatio: Array.from({ length: 10 }, () => 0.5),
    }),
    eth_maxPriorityFeePerGas: () => (s.nodeTip === null ? new RpcError("the method eth_maxPriorityFeePerGas does not exist", -32601) : hex(s.nodeTip)),
    eth_estimateGas: () => hex(s.estimate),
    eth_call: "0x",
    eth_sendRawTransaction: ([raw]: unknown[]) => keccak256(raw as Hex),
    eth_getTransactionByHash: null,
    eth_getTransactionReceipt: null,
  };
}

/** A JSON-RPC error as a node would return it (negative code). */
export const nodeError = (message: string, code = -32000) => new RpcError(message, code);
/** A transport failure (no JSON-RPC code), like rpc.ts produces on a timeout. */
export const timeoutError = (method = "eth_sendRawTransaction") => new RpcError(`RPC request ${method} failed: timed out after 15000 ms`);
