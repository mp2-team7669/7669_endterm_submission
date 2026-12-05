/** Shared RPC fixtures for the WP7 tests: a scripted read-only node with ENS, Multicall3 balances and fees. */
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, getAddress, parseAbi, parseGwei, type Hex } from "viem";
import { normalize } from "viem/ens";
import { getChain, SEPOLIA } from "../../../src/chain/config";
import { blockHash, createMockRpc, hex, SEPOLIA_CHAIN_HEX, type Handler, type MockRpc } from "../../mockRpc";
import { ENS_UNIVERSAL_RESOLVER } from "../../../src/chain/ens";
import { RpcError } from "../../../src/chain/rpc";

const multicallAbi = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) returns (Result[])",
]);
const word = (v: string | bigint) => `0x${(typeof v === "bigint" ? v.toString(16) : v.replace(/^0x/, "").toLowerCase()).padStart(64, "0")}`;
const RESOLVER = "0x8FADE66B79cC9f707aB26799354482EB93a5B7dD";
const urAbi = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes result, address resolver)"]);
/** A name's DNS wire format (chain/ens.ts sends it) back to text. */
const fromDns = (h: Hex) => {
  const b = Buffer.from(h.slice(2), "hex");
  const labels: string[] = [];
  for (let i = 0; b[i]; i += b[i]! + 1) labels.push(b.subarray(i + 1, i + 1 + b[i]!).toString("utf8"));
  return labels.join(".");
};

export interface NodeState {
  chainId?: string;
  eth?: bigint;
  /** ERC-20 balances by lower-case token address. */
  tokens?: Record<string, bigint>;
  /** eth_getCode by lower-case address; default "0x". */
  code?: Record<string, string>;
  /** ENS name -> address. */
  ens?: Record<string, string>;
  baseFee?: bigint;
  tip?: bigint;
  block?: bigint;
  /** Transactions by hash: eth_getTransactionByHash / eth_getTransactionReceipt results (null = unknown). */
  txs?: Record<string, { tx: unknown; receipt: unknown }>;
  /** Any other handlers. */
  extra?: Record<string, Handler>;
}

export function mockNode(s: NodeState = {}): MockRpc {
  const multicall3 = getChain(SEPOLIA).multicall3.toLowerCase();
  const ensByName = new Map(Object.entries(s.ens ?? {}).map(([name, addr]) => [normalize(name), addr]));
  return createMockRpc({
    eth_chainId: s.chainId ?? SEPOLIA_CHAIN_HEX,
    eth_blockNumber: hex(s.block ?? 1000n),
    eth_getBalance: hex(s.eth ?? 10n ** 18n),
    eth_getBlockByNumber: ([tag]: unknown[]) => {
      const n = tag === "latest" || tag === "finalized" ? (s.block ?? 1000n) - (tag === "finalized" ? 64n : 0n) : BigInt(tag as string);
      return { number: hex(n), hash: blockHash(n), baseFeePerGas: hex(s.baseFee ?? parseGwei("1")) };
    },
    eth_getTransactionCount: hex(8n),
    eth_getTransactionByHash: ([h]: unknown[]) => s.txs?.[String(h)]?.tx ?? null,
    eth_getTransactionReceipt: ([h]: unknown[]) => s.txs?.[String(h)]?.receipt ?? null,
    eth_maxPriorityFeePerGas: hex(s.tip ?? parseGwei("1")),
    eth_getCode: (p: unknown[]) => s.code?.[String(p[0]).toLowerCase()] ?? "0x",
    eth_call: (p: unknown[]) => {
      const { to, data } = p[0] as { to: string; data: Hex };
      if (to.toLowerCase() === multicall3) {
        const { args } = decodeFunctionData({ abi: multicallAbi, data });
        const results = (args[0] as readonly { target: string }[]).map((c) => {
          const bal = s.tokens?.[c.target.toLowerCase()];
          return bal === undefined ? { success: false, returnData: "0x" as Hex } : { success: true, returnData: word(bal) as Hex };
        });
        return encodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", result: results });
      }
      if (to.toLowerCase() === ENS_UNIVERSAL_RESOLVER.toLowerCase()) {
        const { args } = decodeFunctionData({ abi: urAbi, data });
        const addr = ensByName.get(fromDns(args[0]));
        if (!addr) return new RpcError("execution reverted", 3, "0x77209fe8"); // ResolverNotFound
        return encodeFunctionResult({ abi: urAbi, functionName: "resolve", result: [encodeAbiParameters([{ type: "address" }], [getAddress(addr)]), RESOLVER] });
      }
      throw new Error(`unexpected eth_call to ${to}`);
    },
    ...s.extra,
  });
}
