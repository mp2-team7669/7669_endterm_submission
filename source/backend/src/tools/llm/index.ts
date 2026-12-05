/**
 * The masked tool layer (WP3): the only tools the LLM sees. Raw-data tools (tools/read.ts,
 * tools/info.ts) stay for the fast path and the UI.
 */
import type { Parent } from "../../schemas/intent";
import type { ToolDefinition } from "../registry";
import type { LlmToolName } from "./tools";

export { createLlmTools, LLM_TOOL_NAMES, roughPct, type LlmToolDeps, type LlmToolName } from "./tools";
export { defaultBackends, type LlmToolBackends, type LlmToolPlatform } from "./backends";
export { availableSlots, literalValueReason, refArg, toolArgsReason, unknownRefReason, type RefArgOptions } from "./reasons";

/**
 * Parents whose requests may reach the LLM (F_security and fallback never do; I_contact is the v2
 * classifier's contact parent, handled by code, which the previous pipeline never sees).
 */
export type LlmParent = Exclude<Parent, "F_security" | "fallback" | "I_contact">;

/**
 * Which tools the prompt of each parent lists (WP5 buildPrompt). llm.webSearch is listed for
 * E_information, but createLlmTools only creates it on turns whose intent allows web search.
 */
export const LLM_TOOLS_BY_PARENT: Record<LlmParent, readonly LlmToolName[]> = {
  A_wallet: ["llm.holdingsSummary", "llm.spendingByBucket", "llm.recentActivity", "llm.canAfford", "llm.txStatus", "llm.price", "llm.gasLevel"],
  B_transactions: ["llm.canAfford", "llm.gasLevel", "llm.swapQuote", "llm.recipientInfo", "llm.txStatus", "llm.price"],
  C_scheduled: ["llm.canAfford", "llm.gasLevel", "llm.recipientInfo", "llm.price"],
  D_permissions: ["llm.recipientInfo", "llm.holdingsSummary"],
  E_information: ["llm.price", "llm.gasLevel", "llm.swapQuote", "llm.webSearch", "llm.txStatus"],
  G_dialogue: [],
  H_app: [],
};

/** The tools of `all` that a parent's prompt may use, in the map's order. */
export function llmToolsFor(parent: LlmParent, all: readonly ToolDefinition[]): ToolDefinition[] {
  const names = LLM_TOOLS_BY_PARENT[parent];
  return names.map((n) => all.find((t) => t.name === n)).filter((t): t is ToolDefinition => t !== undefined);
}
