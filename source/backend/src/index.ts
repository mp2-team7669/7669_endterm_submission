import { SEPOLIA, type ChainConfig } from "./chain/config";
import { createPlatformRpcClient } from "./chain/readRpc";
import type { Platform } from "./platform/types";
import type { AgentContext } from "./pipeline/orchestrator/draft";
import type { ModelClient } from "./pipeline/planner/model";
import { runAgentTurn } from "./pipeline/orchestrator/agentTurn";
import { createInfoTools } from "./tools/info";
import { createReadTools } from "./tools/read";
import { createToolRegistry } from "./tools/registry";

export type { Platform, WalletSummary, Account } from "./platform/types";
export type { ChatMessage, ModelClient, ModelReply } from "./pipeline/planner/model";
export type { TraceEntry, TurnResult } from "./pipeline/orchestrator/loop";
export type { AgentTurnResult } from "./pipeline/orchestrator/agentTurn";
export type { AgentContext, AgentDraft } from "./pipeline/orchestrator/draft";
export type { Price, PriceSymbol } from "./prices/feed";
export type { SearchResult } from "./web/search";
export { PRICE_SYMBOLS } from "./prices/feed";
export { WEB_SEARCH_INTENTS, webSearchAllowed } from "./tools/info";
export * from "./schemas";
// The app's agent worker bundles this file: export nothing that reaches node-llama-cpp (e.g. the harness agent).

export interface Agent {
  /**
   * `ctx` = the wallet and account selected in the UI; needed for the agent to prepare a send or swap draft.
   * `turn.allowWebSearch` shows web.search to the model on this turn (off by default; see webSearchAllowed).
   */
  handleMessage(text: string, ctx?: AgentContext, turn?: { allowWebSearch?: boolean }): Promise<unknown>;
}

/**
 * Without `model` the agent echoes, as before. With one, each message runs one turn through the
 * security pipeline (Prompt Guard -> read-only tool loop -> Alignment Check -> decider) and
 * returns an AgentTurnResult. No conversation history yet: every message starts fresh.
 */
export async function createAgent(opts: { platform: Platform; assetBase: string; model?: ModelClient }): Promise<Agent> {
  const { model } = opts;
  if (!model) {
    return {
      async handleMessage(text) {
        return { echo: text }; // replaced by the real pipeline once a model is chosen
      },
    };
  }
  // Reads go through the app's RPC (sidecar), which only serves Sepolia.
  const rpc = createPlatformRpcClient(opts.platform.rpc);
  const getRpc = (chain: ChainConfig) => {
    if (chain.chainId !== SEPOLIA) throw new Error(`Only Sepolia is available through the app's RPC, not ${chain.name}.`);
    return rpc;
  };
  const registry = createToolRegistry([...createReadTools({ platform: opts.platform, getRpc }), ...createInfoTools({ platform: opts.platform })]);
  return {
    handleMessage: (text, ctx, turn) =>
      runAgentTurn({
        model,
        registry,
        security: opts.platform.security,
        drafts: opts.platform.drafts,
        message: text,
        ...(ctx ? { ctx } : {}),
        allowWebSearch: turn?.allowWebSearch === true,
      }),
  };
}
