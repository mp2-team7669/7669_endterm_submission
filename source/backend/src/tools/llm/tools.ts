/**
 * WP3: the masked tool layer, the only tools the LLM is given (docs/tasks/harness-pipeline.md §7).
 *
 *   llm.canAfford        amount, token        -> { sufficient } or { sufficient: false, missing, shortByPct }
 *   llm.gasLevel         -                    -> { level, feeShareOfAmountPct }
 *   llm.swapQuote        from, to, amount     -> { rate, rateUnit, priceImpactPct, feePct, bestVenue, routeCount }
 *   llm.txStatus         tx_hash or "latest"  -> { status, confirmations, required }
 *   llm.recipientInfo    recipient            -> { kind, possiblePoisoning, sentBefore }
 *   llm.price            token                -> { token, usd, stale, ageSeconds }
 *   llm.webSearch        query                -> unchanged results (only for WEB_SEARCH_INTENTS); a token
 *                                             slot's ref in the query is filled in by code
 *   llm.holdingsSummary  -                    -> { held, shares: [{ token, sharePct }], unpriced }
 *
 * Arguments are slot refs of the CURRENT request (resolved by the session's EntityVault), or a
 * fixed value where the table allows (a verified token symbol, "latest"). Answers, not data: no
 * balances, no amounts, no addresses, no names, no gas in ETH. Rough percentages are whole numbers
 * rounded to 5, and public market numbers (price, rate) are JSON numbers, so the toLlm() gate keeps
 * them (it masks numbers inside strings).
 *
 * Errors never contain a value: a failing helper's message is replaced by a fixed one.
 * Every result still goes through toLlm() and Prompt Guard before the model sees it (WP2).
 */
import { z } from "zod";
import { formatUnits } from "../../chain/balances";
import { SEPOLIA, TOKEN_LISTS } from "../../chain/config";
import { isAddress, normalizeAddress } from "../../chain/encoding";
import { confusable } from "../../contacts/similarity";
import type { Contacts } from "../../contacts/types";
import { canonical, type EntityVault } from "../../pipeline/harness/entities";
import { VERIFIED_TOKENS } from "../../pipeline/harness/mask";
import { PRICE_SYMBOLS, type Price } from "../../prices/feed";
import { NATIVE_ETH, TOKENS } from "../../swap/aggregator";
import { parseUnits } from "../../tx/units";
import { MAX_QUERY } from "../../web/search";
import { webSearchAllowed } from "../info";
import { defineTool, type ToolDefinition } from "../registry";
import { defaultBackends, type LlmToolBackends, type LlmToolPlatform } from "./backends";
import { recentActivity, spendingByBucket, type ActivityTx, type Period } from "./activity";
import { refArg } from "./reasons";

export const LLM_TOOL_NAMES = [
  "llm.canAfford",
  "llm.gasLevel",
  "llm.swapQuote",
  "llm.txStatus",
  "llm.recipientInfo",
  "llm.price",
  "llm.webSearch",
  "llm.holdingsSummary",
  "llm.spendingByBucket",
  "llm.recentActivity",
] as const;
export type LlmToolName = (typeof LLM_TOOL_NAMES)[number];

export interface LlmToolDeps {
  platform: LlmToolPlatform;
  /** The session's vault; its current request decides which refs resolve. */
  vault: EntityVault;
  contacts: Contacts;
  /** The account selected in the UI (AgentContext.from). Tools that read balances need it. */
  account?: string;
  /** The turn's intents: llm.webSearch exists only for WEB_SEARCH_INTENTS (tools/info.ts). */
  intents: readonly string[];
  /** Replaces the defaults (tests; a future Tor RPC). */
  backends?: Partial<LlmToolBackends>;
  /**
   * The hash of the account's most recent transaction, for llm.txStatus "latest".
   * PLACEHOLDER(latest-tx): tracked transactions live in the Rust store, which the worker can't read
   * yet. Without this, "latest" answers that no recent transaction is known.
   */
  latestTxHash?: (account: string) => Promise<string | null>;
  /**
   * ENS name -> address. PLACEHOLDER(ens-resolution): no ENS resolver exists in chain/ yet (WP7's
   * recipient precheck needs one too). Without it, an ENS recipient answers kind "unresolved".
   */
  resolveEns?: (name: string) => Promise<string | null>;
  /**
   * Whether this account sent to the address before. PLACEHOLDER(recipient-history): needs the
   * transfer history (chain/logs or the tracked-tx store). Without it, sentBefore is null.
   */
  sentBefore?: (account: string, address: string) => Promise<boolean | null>;
  /**
   * The account's recorded transactions (recipient, amount, token, bucket, status, time), for the two summary tools.
   * Without it they answer that no history is available.
   */
  activity?: (account: string) => Promise<ActivityTx[]>;
}

/** A failure whose message is safe to show the model (no values). */
class ToolFail extends Error {}

/** Verified tokens with what the tools need. ETH is the native coin. */
interface KnownToken {
  symbol: string;
  address: string;
  decimals: number;
  native: boolean;
}

const KNOWN_TOKENS: ReadonlyMap<string, KnownToken> = (() => {
  const m = new Map<string, KnownToken>();
  for (const t of TOKENS) {
    m.set(t.symbol.toUpperCase(), { symbol: t.symbol, address: t.address.toLowerCase(), decimals: t.decimals, native: t.address === NATIVE_ETH });
  }
  for (const t of TOKEN_LISTS[SEPOLIA] ?? []) {
    const s = t.symbol.toUpperCase();
    if (!m.has(s)) m.set(s, { symbol: t.symbol, address: t.address.toLowerCase(), decimals: t.decimals, native: false });
  }
  for (const s of [...m.keys()]) if (!VERIFIED_TOKENS.has(s)) m.delete(s);
  return m;
})();

const SWAPPABLE = new Set(TOKENS.map((t) => t.symbol.toUpperCase()));
const PRICED = new Set<string>(PRICE_SYMBOLS);

/** Typical gas units when no estimate is possible. DECISION(gas-approximation): rough values. */
const GAS_ETH_SEND = 21_000n;
const GAS_TOKEN_SEND = 65_000n;
/**
 * Price per gas (base fee + tip) thresholds for llm.gasLevel, in gwei.
 * DECISION(gas-level-thresholds): rough values for Sepolia; tune with real data.
 */
const GAS_LOW_GWEI = 5n;
const GAS_HIGH_GWEI = 30n;
const GWEI = 1_000_000_000n;

/** A fraction (num / den) as a whole percent rounded to 5 (1 below 5%, 0 only when exactly 0). */
export function roughPct(num: bigint, den: bigint): number {
  if (den <= 0n || num <= 0n) return 0;
  const pct = Number((num * 10_000n) / den) / 100;
  if (pct < 5) return Math.max(1, Math.round(pct));
  return Math.round(pct / 5) * 5;
}

export function createLlmTools(deps: LlmToolDeps): ToolDefinition[] {
  const { vault } = deps;
  const b: LlmToolBackends = { ...defaultBackends(deps.platform), ...deps.backends };
  const tokenLiterals = new Set(KNOWN_TOKENS.keys());
  const priceLiterals = new Set<string>(PRICE_SYMBOLS);

  const account = (): string => {
    if (!deps.account || !isAddress(deps.account)) throw new ToolFail("No account is selected in the app.");
    return normalizeAddress(deps.account);
  };

  /** A token argument (slot ref or verified symbol) -> the verified token. */
  const token = (arg: string): KnownToken => {
    const value = arg.startsWith("{{") ? vault.resolve(arg) : arg;
    const t = value === null ? undefined : KNOWN_TOKENS.get(value.trim().toUpperCase());
    if (!t) throw new ToolFail("That token is not in the app's verified token list.");
    return t;
  };

  /** An amount slot -> raw units of `t`. USD amounts ("$50") are converted with the live price. */
  const amountRaw = async (arg: string, t: KnownToken): Promise<bigint> => {
    const value = vault.resolve(arg);
    if (value === null) throw new ToolFail("The amount is not part of this request.");
    const v = value.trim();
    if (v.endsWith("%")) throw new ToolFail("A percentage is not an exact amount; ask the user for one.");
    if (/^[₹€£]/u.test(v)) throw new ToolFail("Only USD amounts can be converted.");
    const plain = canonical(v, "AMT");
    try {
      if (!v.startsWith("$")) return parseUnits(plain, t.decimals);
      const usd = await usdPrice(t.symbol);
      if (usd === null) throw new ToolFail("No live price is available to convert the USD amount.");
      return (parseUnits(plain, 6) * 10n ** BigInt(t.decimals)) / parseUnits(usd, 6);
    } catch (e) {
      if (e instanceof ToolFail) throw e;
      throw new ToolFail("The amount is not a plain number.");
    }
  };

  /** USD price of a symbol as a 6-decimal string, or null. */
  const usdPrice = async (symbol: string): Promise<string | null> => {
    if (!PRICED.has(symbol.toUpperCase())) return null;
    let prices: Price[];
    try {
      prices = await b.prices();
    } catch {
      return null;
    }
    const usd = prices.find((p) => p.symbol === symbol.toUpperCase())?.usd ?? null;
    if (usd === null || !/^\d+(\.\d+)?$/.test(usd)) return null;
    const [whole, frac = ""] = usd.split(".");
    return `${whole}.${frac.slice(0, 6) || "0"}`;
  };

  /** The account's recorded transactions, for the summary tools. */
  const history = async (): Promise<ActivityTx[]> => {
    if (!deps.activity) throw new ToolFail("No payment history is available for this account.");
    return deps.activity(account());
  };

  /** USD price per symbol, for the symbols that have one. */
  const priceTable = async (): Promise<Map<string, number>> => {
    const m = new Map<string, number>();
    try {
      for (const p of await b.prices()) if (p.usd !== null && /^\d+(\.\d+)?$/.test(p.usd)) m.set(p.symbol.toUpperCase(), Number(p.usd));
    } catch {
      // no prices: every payment counts as unpriced
    }
    return m;
  };

  /** Runs a tool body; anything that is not a ToolFail becomes a fixed message (no RPC text, no values). */
  const safe =
    <A>(what: string, run: (args: A) => Promise<unknown>) =>
    async (args: A) => {
      try {
        return await run(args);
      } catch (e) {
        if (e instanceof ToolFail) throw e;
        throw new ToolFail(`Could not ${what} right now.`);
      }
    };

  const pricePerGas = async () => {
    const f = await b.feeData();
    return f.baseFeePerGas + f.maxPriorityFeePerGas;
  };

  /** Worst-case fee of sending `t` (wei): from estimateGas when it works, else typical gas × (2 × base + tip). */
  const maxFeeFor = async (from: string, t: KnownToken, human: string): Promise<bigint> => {
    const recipient = vault.resolve("{{slot.recipient}}");
    const to = recipient && isAddress(recipient) ? normalizeAddress(recipient) : from;
    try {
      const est = await b.estimate({
        account: from,
        action: t.native ? { type: "send_eth", to, amount: human } : { type: "send_token", token: t.address, to, amount: human },
      });
      if (est.ok) return BigInt(est.total.maxFee);
    } catch {
      // fall through to the approximation
    }
    const f = await b.feeData();
    return (t.native ? GAS_ETH_SEND : GAS_TOKEN_SEND) * (2n * f.baseFeePerGas + f.maxPriorityFeePerGas);
  };

  const tools: ToolDefinition[] = [
    defineTool({
      name: "llm.canAfford",
      description:
        "Whether the selected account can pay this amount of the token plus the network fee. Answers sufficient true/false, what is missing (token, or ETH for the fee), and a rough percentage short. Never returns balances.",
      args: z.strictObject({
        amount: refArg(vault, { tool: "llm.canAfford", field: "amount", slots: ["amount"] }),
        token: refArg(vault, { tool: "llm.canAfford", field: "token", slots: ["token", "from_token"], literals: tokenLiterals }),
      }),
      run: safe("check the balance", async ({ amount, token: tokenArg }) => {
        const from = account();
        const t = token(tokenArg);
        const raw = await amountRaw(amount, t);
        if (raw <= 0n) throw new ToolFail("The amount must be more than zero.");
        const fee = await maxFeeFor(from, t, formatUnits(raw, t.decimals));
        const eth = await b.ethBalance(from);
        if (!t.native) {
          const held = (await b.tokenBalances(from, [t.address])).get(t.address) ?? null;
          if (held === null) throw new ToolFail("Could not read the token balance.");
          if (held < raw) return { sufficient: false, missing: "token", shortByPct: roughPct(raw - held, raw) };
        }
        const needEth = (t.native ? raw : 0n) + fee;
        if (eth < needEth) return { sufficient: false, missing: t.native ? "eth" : "eth_for_fee", shortByPct: roughPct(needEth - eth, needEth) };
        return { sufficient: true };
      }),
    }),

    defineTool({
      name: "llm.gasLevel",
      description:
        "How expensive the network fee is right now (low, normal or high), and, when the request has an amount, roughly what share of it a transfer fee would be. Never returns fee amounts.",
      args: z.strictObject({}),
      run: safe("read the network fee", async () => {
        const price = await pricePerGas();
        const level = price < GAS_LOW_GWEI * GWEI ? "low" : price < GAS_HIGH_GWEI * GWEI ? "normal" : "high";
        return { level, feeShareOfAmountPct: await feeShare(price) };
      }),
    }),

    defineTool({
      name: "llm.swapQuote",
      description:
        "Quote a swap on Sepolia: the exchange rate, price impact %, pool fee %, the best venue and how many routes were compared. Never returns amounts. Nothing is prepared or signed.",
      args: z.strictObject({
        from_token: refArg(vault, { tool: "llm.swapQuote", field: "from_token", slots: ["from_token", "token"], literals: tokenLiterals }),
        to_token: refArg(vault, { tool: "llm.swapQuote", field: "to_token", slots: ["to_token"], literals: tokenLiterals }),
        amount: refArg(vault, { tool: "llm.swapQuote", field: "amount", slots: ["amount"] }),
      }),
      run: safe("get a quote", async ({ from_token, to_token, amount }) => {
        const tin = token(from_token);
        const tout = token(to_token);
        if (tin.symbol === tout.symbol) throw new ToolFail("The two tokens must be different.");
        if (!SWAPPABLE.has(tin.symbol.toUpperCase()) || !SWAPPABLE.has(tout.symbol.toUpperCase())) {
          throw new ToolFail("That pair can't be swapped in the app.");
        }
        const raw = await amountRaw(amount, tin);
        if (raw <= 0n) throw new ToolFail("The amount must be more than zero.");
        const q = await b.quote({ tokenIn: tin.symbol, tokenOut: tout.symbol, amountIn: formatUnits(raw, tin.decimals), slippageBps: 50 });
        const rate = Number(q.amountOut) / Number(q.amountIn);
        return {
          rate: Number.isFinite(rate) ? Number(rate.toPrecision(6)) : null,
          rateUnit: `${q.tokenOut.symbol} per ${q.tokenIn.symbol}`,
          priceImpactPct: q.priceImpactPct,
          feePct: q.best.feePct,
          bestVenue: q.best.name,
          routeCount: q.routes.length,
        };
      }),
    }),

    defineTool({
      name: "llm.txStatus",
      description: 'Status of the request\'s transaction ({{slot.tx_hash}}) or of the account\'s latest one ("latest"): pending, confirmed, reverted, ..., with confirmations.',
      args: z.strictObject({
        tx: refArg(vault, { tool: "llm.txStatus", field: "tx", slots: ["tx_hash"], literals: new Set(["latest"]) }),
      }),
      run: safe("read the transaction", async ({ tx }) => {
        let hash: string | null;
        if (tx.trim().toLowerCase() === "latest") {
          hash = deps.latestTxHash ? await deps.latestTxHash(account()) : null;
          if (!hash) throw new ToolFail("No recent transaction is known for this account.");
        } else {
          hash = vault.resolve(tx);
        }
        if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new ToolFail("That is not a transaction hash.");
        const s = await b.txStatus(hash);
        return { status: s.outcome, confirmations: s.confirmations, required: s.required };
      }),
    }),

    defineTool({
      name: "llm.recipientInfo",
      description:
        "What the request's recipient is: a saved contact, a new address, or a contract; whether it looks like a saved contact (possible address poisoning); and whether this account sent to it before. Never returns the address or the contact name.",
      args: z.strictObject({
        recipient: refArg(vault, { tool: "llm.recipientInfo", field: "recipient", slots: ["recipient", "recipient_name"] }),
      }),
      run: safe("check the recipient", async ({ recipient }) => {
        const value = vault.resolve(recipient);
        if (value === null) throw new ToolFail("The recipient is not part of this request.");
        let address: string | null = null;
        const v = value.trim();
        if (isAddress(v)) {
          address = normalizeAddress(v);
        } else if (/\.eth$/i.test(v)) {
          address = deps.resolveEns ? await deps.resolveEns(v) : null;
          if (!address) return { kind: "unresolved", possiblePoisoning: false, sentBefore: null };
          address = normalizeAddress(address);
        } else {
          const matches = await deps.contacts.findByName(v);
          if (matches.length === 0) return { kind: "unknown name", possiblePoisoning: false, sentBefore: null };
          if (matches.length > 1) return { kind: "ambiguous name", matchCount: matches.length, possiblePoisoning: false, sentBefore: null };
          address = normalizeAddress(matches[0]!.address);
        }
        const contact = await deps.contacts.findByAddress(address);
        const code = await b.getCode(address);
        const kind = contact ? "saved contact" : code && code !== "0x" ? "contract" : "new address";
        const possiblePoisoning = !contact && (await deps.contacts.list()).some((c) => confusable(c.address, address!));
        const sentBefore = deps.sentBefore && deps.account ? await deps.sentBefore(account(), address) : null;
        return { kind, possiblePoisoning, sentBefore };
      }),
    }),

    defineTool({
      name: "llm.price",
      description: `Live public USD price of ${PRICE_SYMBOLS.join(", ")}. usd is null when no live price is available.`,
      args: z.strictObject({
        token: refArg(vault, { tool: "llm.price", field: "token", slots: ["token", "from_token", "to_token"], literals: priceLiterals }),
      }),
      run: safe("read the price", async ({ token: tokenArg }) => {
        const value = tokenArg.startsWith("{{") ? vault.resolve(tokenArg) : tokenArg;
        const symbol = value?.trim().toUpperCase() ?? "";
        if (!PRICED.has(symbol)) throw new ToolFail(`Prices are available for ${PRICE_SYMBOLS.join(", ")} only.`);
        const p = (await b.prices()).find((x) => x.symbol === symbol);
        if (!p) throw new ToolFail("No price is available for that token.");
        return {
          token: symbol,
          usd: p.usd === null ? null : Number(p.usd),
          stale: p.stale,
          ageSeconds: p.at === null ? null : Math.max(0, Math.round((Date.now() - p.at) / 1000)),
        };
      }),
    }),

    defineTool({
      name: "llm.holdingsSummary",
      description: "Which verified tokens the selected account holds, and each one's rough share of the total USD value (tokens without a live price are listed separately). Never returns amounts.",
      args: z.strictObject({}),
      run: safe("read the holdings", async () => {
        const from = account();
        const tokens = [...KNOWN_TOKENS.values()];
        const erc20 = tokens.filter((t) => !t.native).map((t) => t.address);
        const [eth, balances] = await Promise.all([b.ethBalance(from), b.tokenBalances(from, erc20)]);
        const held: { t: KnownToken; raw: bigint }[] = [];
        for (const t of tokens) {
          const raw = t.native ? eth : (balances.get(t.address) ?? null);
          if (raw !== null && raw > 0n) held.push({ t, raw });
        }
        // USD value in micro-dollars per token, for the shares only
        const valued: { symbol: string; micro: bigint }[] = [];
        const unpriced: string[] = [];
        for (const { t, raw } of held) {
          const usd = await usdPrice(t.symbol);
          if (usd === null) unpriced.push(t.symbol);
          else valued.push({ symbol: t.symbol, micro: (raw * parseUnits(usd, 6)) / 10n ** BigInt(t.decimals) });
        }
        const total = valued.reduce((s, v) => s + v.micro, 0n);
        return {
          held: held.map((h) => h.t.symbol),
          shares: total > 0n ? valued.map((v) => ({ token: v.symbol, sharePct: roughPct(v.micro, total) })) : [],
          unpriced,
        };
      }),
    }),

    defineTool({
      name: "llm.spendingByBucket",
      description: "How the account's spending splits over the user's spending buckets (food, travel, ...) in the last \"week\" or \"month\": per bucket a payment count, a rough share and a size word (tiny to very_large). Never returns amounts.",
      args: z.strictObject({ period: z.enum(["week", "month"]).describe('"week" or "month"') }),
      run: safe("read the spending", async ({ period }) => {
        const txs = await history();
        const prices = await priceTable();
        return spendingByBucket(txs, (t) => prices.get(t.toUpperCase()) ?? null, period as Period);
      }),
    }),

    defineTool({
      name: "llm.recentActivity",
      description: 'What the account did in the last "week" or "month", as counts only: sends, swaps, pending, failed, how many recipients (and how many of them new), and a size word for the biggest payment.',
      args: z.strictObject({ period: z.enum(["week", "month"]).describe('"week" or "month"') }),
      run: safe("read the recent activity", async ({ period }) => {
        const txs = await history();
        const prices = await priceTable();
        return recentActivity(txs, (t) => prices.get(t.toUpperCase()) ?? null, period as Period);
      }),
    }),
  ];

  const TOKEN_SLOT_REF = /\{\{slot\.(?:token|from_token|to_token)\}\}/g;
  const TICKER = /^[A-Za-z][A-Za-z0-9]{1,10}$/;
  if (webSearchAllowed(deps.intents)) {
    tools.push(
      defineTool({
        name: "llm.webSearch",
        description:
          "Search the web for current crypto news, market events, a token's price or reputation, or how something works. Up to 5 results (title, URL, snippet). Never put addresses, hashes, amounts or placeholders in the query; a token the user named may be written as its slot reference, e.g. {{slot.token}}.",
        args: z.strictObject({ query: z.string().min(1).max(MAX_QUERY) }),
        run: async ({ query: asked }) => {
          // A token the user named reaches the model only as its slot reference (an unverified one is
          // masked), so code fills it in here, as it fills every value: only token slots, and only a
          // ticker-shaped value. Anything else stays a reference and is refused below.
          const query = asked.replace(TOKEN_SLOT_REF, (ref) => {
            const v = vault.resolve(ref)?.trim() ?? "";
            return TICKER.test(v) ? v : ref;
          });
          if (/\{\{slot\.|\b(?:ADDR|ENS|TX|HEX)_[0-9a-f]{4}|<(?:AMT|TIME|TOKEN)_\d+>/.test(query)) {
            throw new ToolFail("The search query must not contain slot references or placeholders.");
          }
          try {
            return { results: await b.search(query) };
          } catch {
            throw new ToolFail("Web search is not available right now.");
          }
        },
      }),
    );
  }
  return tools;

  /** A transfer fee's rough share of the request's amount, when the request has an ETH (or priced token) amount. */
  async function feeShare(pricePerGasWei: bigint): Promise<number | null> {
    const amountValue = vault.resolve("{{slot.amount}}");
    const tokenValue = vault.resolve("{{slot.token}}") ?? vault.resolve("{{slot.from_token}}");
    if (amountValue === null || tokenValue === null) return null;
    const t = KNOWN_TOKENS.get(tokenValue.trim().toUpperCase());
    if (!t) return null;
    let raw: bigint;
    try {
      raw = await amountRaw("{{slot.amount}}", t);
    } catch {
      return null;
    }
    if (raw <= 0n) return null;
    const feeWei = (t.native ? GAS_ETH_SEND : GAS_TOKEN_SEND) * pricePerGasWei;
    if (t.native) return roughPct(feeWei, raw);
    const [ethUsd, tokUsd] = await Promise.all([usdPrice("ETH"), usdPrice(t.symbol)]);
    if (ethUsd === null || tokUsd === null) return null;
    const feeMicro = (feeWei * parseUnits(ethUsd, 6)) / 10n ** 18n;
    const amountMicro = (raw * parseUnits(tokUsd, 6)) / 10n ** BigInt(t.decimals);
    return roughPct(feeMicro, amountMicro);
  }
}
