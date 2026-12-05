/**
 * What the masked tools read, behind one small interface so tests can replace it. The defaults wrap
 * code that already exists and run in the agent worker (RPC through Platform.rpc, chain/readRpc.ts):
 *
 *   ethBalance / tokenBalances   chain/balances getEthBalance / getTokenBalances
 *   estimate                     tx/estimate estimateGas
 *   feeData                      latest block base fee + eth_maxPriorityFeePerGas (as tx/fee.ts)
 *   getCode                      eth_getCode
 *   txStatus                     tools/read.ts chain.getTxStatus
 *   quote                        Platform.drafts.quoteSwap (sidecar swap.quote)
 *   prices                       tools/info.ts price feed (Platform.prices)
 *   search                       tools/info.ts web.search (Platform.web, query checked)
 */
import { getEthBalance, getTokenBalances } from "../../chain/balances";
import { DEFAULT_CHAIN_ID, getChain, type ChainConfig } from "../../chain/config";
import { fromQuantity, normalizeAddress } from "../../chain/encoding";
import { createPlatformRpcClient } from "../../chain/readRpc";
import type { RpcClient } from "../../chain/rpc";
import type { WatchOutcome } from "../../chain/watch";
import type { Platform } from "../../platform/types";
import type { Price } from "../../prices/feed";
import type { Quote } from "../../swap/aggregator";
import { estimateGas } from "../../tx/estimate";
import type { EstimateRequest, EstimateResult } from "../../tx/schemas";
import type { SearchResult } from "../../web/search";
import { createInfoTools, WEB_SEARCH_TOOL } from "../info";
import { createReadTools } from "../read";

export interface LlmToolBackends {
  ethBalance(account: string): Promise<bigint>;
  /** balanceOf per token address (lower case); null when the token could not be read. */
  tokenBalances(account: string, tokens: readonly string[]): Promise<Map<string, bigint | null>>;
  estimate(request: EstimateRequest): Promise<EstimateResult>;
  /** Wei per gas. */
  feeData(): Promise<{ baseFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  getCode(address: string): Promise<string>;
  txStatus(hash: string): Promise<{ outcome: WatchOutcome; confirmations: number; required: number }>;
  quote(req: { tokenIn: string; tokenOut: string; amountIn: string; slippageBps: number }): Promise<Quote>;
  prices(): Promise<Price[]>;
  search(query: string): Promise<SearchResult[]>;
}

export type LlmToolPlatform = Pick<Platform, "wallet" | "drafts" | "prices" | "web" | "rpc">;

/** Tip used when the node does not answer eth_maxPriorityFeePerGas (same value as tx/fee.ts). */
const FALLBACK_TIP = 1_500_000_000n;

export function defaultBackends(platform: LlmToolPlatform, getRpc?: (chain: ChainConfig) => RpcClient): LlmToolBackends {
  const rpcFor = getRpc ?? (() => createPlatformRpcClient(platform.rpc));
  const chain = getChain(DEFAULT_CHAIN_ID);
  const rpc = () => rpcFor(chain);
  const read = createReadTools({ platform, getRpc: rpcFor });
  const info = createInfoTools({ platform });
  const tool = (list: typeof read, name: string) => {
    const t = list.find((x) => x.name === name);
    if (!t) throw new Error(`missing tool ${name}`);
    return t;
  };

  return {
    ethBalance: (account) => getEthBalance(rpc(), account),
    tokenBalances: (account, tokens) => getTokenBalances({ rpc: rpc(), chain }, account, [...tokens]),
    estimate: (request) => estimateGas({ getRpc: rpcFor, platform }, request),
    async feeData() {
      const r = rpc();
      const block = await r.request<{ baseFeePerGas?: string } | null>("eth_getBlockByNumber", ["latest", false]);
      if (!block?.baseFeePerGas) throw new Error("no base fee");
      let tip = FALLBACK_TIP;
      try {
        tip = fromQuantity(await r.request<string>("eth_maxPriorityFeePerGas"));
      } catch {
        // older nodes: keep the fallback tip
      }
      return { baseFeePerGas: fromQuantity(block.baseFeePerGas), maxPriorityFeePerGas: tip };
    },
    getCode: (address) => rpc().request<string>("eth_getCode", [normalizeAddress(address), "latest"]),
    async txStatus(hash) {
      const r = (await tool(read, "chain.getTxStatus").run({ hash })) as { outcome: WatchOutcome; confirmations: number; required: number };
      return { outcome: r.outcome, confirmations: r.confirmations, required: r.required };
    },
    quote: (req) => platform.drafts.quoteSwap(req),
    prices: async () => (await platform.prices.get()).prices,
    async search(query) {
      return ((await tool(info, WEB_SEARCH_TOOL).run({ query })) as { results: SearchResult[] }).results;
    },
  };
}
