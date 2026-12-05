/**
 * Information tools that reach outside the chain. Both run in the sidecar.
 *
 *   web.search   Tavily search: titles, URLs and short snippets      platform.web.search (sidecar web.search)
 *   price.get    live USD price of ETH, WETH, USDT, USDC or DAI       platform.prices.get (sidecar price.get)
 *
 * web.search is offered to the model only on turns that allow it (runAgentTurn allowWebSearch, off by
 * default). The intent layer turns it on for WEB_SEARCH_INTENTS. The query is checked here before it
 * goes to the sidecar, and again there. Results are untrusted text: Prompt Guard checks every tool
 * output before the model sees it.
 */
import { z } from "zod";
import type { Platform } from "../platform/types";
import type { Leaf } from "../schemas/intent";
import { PRICE_SYMBOLS } from "../prices/feed";
import { checkQuery, MAX_QUERY } from "../web/search";
import { defineTool, type ToolDefinition } from "./registry";

export const WEB_SEARCH_TOOL = "web.search";

/**
 * Intents whose turns may search the web (decided with ast, 2026-11-23). get_price: the price feed
 * knows only ETH, WETH, USDT, USDC and DAI. check_security_risk: "is this token / site a scam?".
 * Not financial_advice or app_help (the app is explained from our own docs, not the web).
 */
export const WEB_SEARCH_INTENTS = ["get_crypto_news", "get_market_info", "educational_query", "get_price", "check_security_risk"] as const satisfies readonly Leaf[];

/** True when any of the turn's intents may search the web. */
export function webSearchAllowed(intents: readonly string[]): boolean {
  return intents.some((i) => (WEB_SEARCH_INTENTS as readonly string[]).includes(i));
}

export function createInfoTools(deps: { platform: Pick<Platform, "web" | "prices"> }): ToolDefinition[] {
  return [
    defineTool({
      name: WEB_SEARCH_TOOL,
      description:
        "Search the web for current information (news, market events, how something works). Returns up to 5 results with a title, URL and short snippet. Never put addresses, transaction hashes or keys in the query.",
      args: z.strictObject({ query: z.string().min(1).max(MAX_QUERY) }),
      async run({ query }) {
        return { results: await deps.platform.web.search(checkQuery(query)) };
      },
    }),

    defineTool({
      name: "price.get",
      description: `Live USD price of one token: ${PRICE_SYMBOLS.join(", ")}. Stablecoins are pegged at $1. usd is null when no live price is available.`,
      args: z.strictObject({ symbol: z.enum(PRICE_SYMBOLS) }),
      async run({ symbol }) {
        const { prices } = await deps.platform.prices.get();
        const p = prices.find((x) => x.symbol === symbol);
        if (!p) throw new Error(`No price for ${symbol}.`);
        return { ...p, ageSeconds: p.at === null ? null : Math.max(0, Math.round((Date.now() - p.at) / 1000)) };
      },
    }),
  ];
}
