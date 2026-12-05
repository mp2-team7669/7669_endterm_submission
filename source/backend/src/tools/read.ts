// @pipeline tools
/**
 * Read-only agent tools. Each one wraps code that already exists in chain/ or tx/.
 *
 *   wallet.list        wallet names + public addresses       platform.wallet.listWallets
 *   chain.getBalance   ETH or ERC-20 balance                 chain/account resolveAddress + chain/balances balance
 *   chain.getTxStatus  pending / confirmed / reverted + fee  chain/watch trackedFromHash, statusNow, outcomeOf, getReceiptDetails
 *   tx.estimateGas     what a transaction would cost         tx/estimate estimateGas
 *   swap.quote         best Uniswap route for a swap         platform.drafts.quoteSwap (sidecar swap.quote)
 *
 * None of them signs, sends, unlocks a wallet or needs a private key: they only make public RPC reads
 * (eth_getBalance, eth_call, eth_estimateGas, eth_getTransactionReceipt, ...). The model can't pick
 * the RPC endpoint; it comes from the chain config (getChain(chainId).rpcUrl), like tx/estimate.ts.
 *
 * Privacy: results contain public addresses. With a hosted model they leave the laptop with the
 * conversation; revisit when a model is chosen.
 */
import { z } from "zod";
import { resolveAddress } from "../chain/account";
import { balance, formatUnits } from "../chain/balances";
import { DEFAULT_CHAIN_ID, getChain, type ChainConfig } from "../chain/config";
import { createRpcClient, type RpcClient } from "../chain/rpc";
import { Address, ChainId, Hash } from "../chain/types";
import { getReceiptDetails, outcomeOf, statusNow, trackedFromHash } from "../chain/watch";
import type { Platform } from "../platform/types";
import { MAX_SLIPPAGE_BPS, TOKENS } from "../swap/aggregator";
import { estimateGas } from "../tx/estimate";
import { EstimateRequest } from "../tx/schemas";
import { defineTool, type ToolDefinition } from "./registry";

export interface ReadToolDeps {
  platform: Pick<Platform, "wallet" | "drafts"> & Partial<Pick<Platform, "rpc">>;
  /** RPC client for a chain. Defaults to the chain's configured URL (same default as tx/estimate.ts). */
  getRpc?: (chain: ChainConfig) => RpcClient;
}

export function createReadTools(deps: ReadToolDeps): ToolDefinition[] {
  const getRpc = deps.getRpc ?? ((c: ChainConfig) => createRpcClient(c.rpcUrl));

  return [
    defineTool({
      name: "wallet.list",
      description: "List the user's wallets with their public Ethereum addresses. Needs no arguments.",
      args: z.strictObject({}),
      async run() {
        const wallets = await deps.platform.wallet.listWallets();
        return {
          wallets: wallets.map((w) => ({
            name: w.name,
            accounts: w.accounts.filter((a) => a.chainId.startsWith("eip155:")).map((a) => ({ chainId: a.chainId, address: a.address })),
          })),
        };
      },
    }),

    defineTool({
      name: "chain.getBalance",
      description:
        "Balance of one account. `account` is an address or a wallet name. Omit `token` for ETH, or give an ERC-20 contract address. `chainId` defaults to Sepolia.",
      args: z.strictObject({
        account: z.string().min(1).max(128),
        token: Address.optional(),
        chainId: ChainId.optional(),
      }),
      async run({ account, token, chainId }) {
        const chain = getChain(chainId ?? DEFAULT_CHAIN_ID);
        const address = await resolveAddress(deps.platform, account, chain.chainId);
        return balance({ rpc: getRpc(chain), chain }, address, token);
      },
    }),

    defineTool({
      name: "chain.getTxStatus",
      description:
        "Status of a transaction by hash: unknown, pending, included, confirmed, reverted, replaced or dropped, with confirmations and the fee paid once mined. `chainId` defaults to Sepolia.",
      args: z.strictObject({ hash: Hash, chainId: ChainId.optional() }),
      async run({ hash, chainId }) {
        const chain = getChain(chainId ?? DEFAULT_CHAIN_ID);
        if (deps.platform.rpc?.transactionStatus) {
          if (chain.numericId !== 11155111) throw new Error("The wallet broker only queries Sepolia.");
          const status = await deps.platform.rpc.transactionStatus(hash);
          return { ...status, receipt: status.receipt && { feeEth: status.receipt.fee } };
        }
        const rpc = getRpc(chain);
        // Same steps as the "send.status" handler in backend/server/bridge.ts. Repeated on purpose
        // (agreed with ast, 2026-11-23): sharing it would mean editing the teammates' sidecar code,
        // which is outside this change. Follow-up for the bridge owner: move this into chain/watch.ts
        // and have both call it.
        const tracked = await trackedFromHash(rpc, chain, hash);
        if (!tracked) return { outcome: "unknown", confirmations: 0, required: chain.confirmations, blockNumber: null, warnings: [], receipt: null };
        const { status } = await statusNow({ rpc, chain }, tracked);
        const r = await getReceiptDetails(rpc, hash);
        return {
          outcome: outcomeOf(status),
          confirmations: status.confirmations,
          required: chain.confirmations,
          blockNumber: status.blockNumber,
          warnings: status.warnings,
          receipt: r && {
            gasUsed: r.gasUsed.toString(),
            effectiveGasPriceWei: r.effectiveGasPrice.toString(),
            feeWei: r.fee.toString(),
            feeEth: formatUnits(r.fee, 18),
          },
        };
      },
    }),

    defineTool({
      name: "tx.estimateGas",
      description:
        "Estimate the fee of a transaction (ETH send, token send or swap) without signing or sending it. Returns ok:false with a code when it would fail.",
      args: EstimateRequest,
      async run(request) {
        return estimateGas({ getRpc, platform: deps.platform }, request);
      },
    }),

    defineTool({
      name: "swap.quote",
      description:
        `Quote a token swap on Sepolia (Uniswap): expected and minimum output for an amount in. Tokens by symbol (${TOKENS.map((t) => t.symbol).join(", ")}). \`slippageBps\` defaults to 50 (0.5%). Quoting only reads; nothing is prepared or signed.`,
      args: z.strictObject({
        tokenIn: z.string().min(1).max(64),
        tokenOut: z.string().min(1).max(64),
        amountIn: z.string().regex(/^\d+(\.\d{1,18})?$/, "amount as a decimal string, e.g. \"0.01\""),
        slippageBps: z.number().int().min(1).max(MAX_SLIPPAGE_BPS).default(50),
      }),
      async run(req) {
        const q = await deps.platform.drafts.quoteSwap(req);
        // Only what the model needs to answer; router addresses, paths and other routes stay out.
        return {
          tokenIn: q.tokenIn.symbol,
          tokenOut: q.tokenOut.symbol,
          amountIn: q.amountIn,
          amountOut: q.amountOut,
          minimumAmountOut: q.minimumAmountOut,
          slippageBps: q.slippageBps,
          price: q.price,
          priceImpactPct: q.priceImpactPct,
          route: q.best.name,
          estimatedGas: q.best.estimatedGas,
          quotedAt: q.quotedAt,
        };
      },
    }),
  ];
}
