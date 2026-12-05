/**
 * Step 5b: the fast path (docs/tasks/harness-pipeline.md §4). Simple reads are answered from code with
 * the existing tools and fixed templates (assets/config/fast_path_templates.json): real values,
 * formatted in code. No LLM, no alignment check, nothing goes to any model.
 *
 *   check_balance, view_token_holdings, get_wallet_address, check_tx_status, view_tx_history,
 *   get_price, get_network_info, view_schedules, view_permissions
 *
 * Anything the templates can't answer falls through to the LLM path: a question that needs reasoning
 * ("is my balance enough for rent?"), a value the templates don't cover (an unverified token, a fiat
 * other than USD), or a source this Platform doesn't have. `pipeline.fastPath: false` turns it off.
 *
 * Result kinds: answer (done), fallthrough (go to step 6), error (a read failed: fixed reply; the
 * LLM's tools would hit the same failure).
 */
import { getAddress } from "viem";
import { getEthBalance, getTokenBalances } from "../../chain/balances";
import { CHAINS, getChain, SEPOLIA, type ChainConfig } from "../../chain/config";
import { fromQuantity } from "../../chain/encoding";
import { createPlatformRpcClient } from "../../chain/readRpc";
import type { Platform } from "../../platform/types";
import { PRICE_SYMBOLS } from "../../prices/feed";
import type { HarnessContext } from "../../schemas/harness";
import type { Leaf } from "../../schemas/intent";
import { pipelineOptions, type SecurityConfig } from "../../security/switches";
import { TOKENS } from "../../swap/aggregator";
import { createInfoTools } from "../../tools/info";
import { createReadTools } from "../../tools/read";
import type { ToolDefinition } from "../../tools/registry";
import T from "../../../assets/config/fast_path_templates.json";
import { formatAbout, verifiedToken } from "./prechecks/facts";
import { shortAddress } from "./prechecks/recipient";
import type { SlotValues } from "./prechecks/types";

export const FAST_PATH_INTENTS = [
  "check_balance",
  "view_token_holdings",
  "get_wallet_address",
  "check_tx_status",
  "view_tx_history",
  "get_price",
  "get_network_info",
  "view_schedules",
  "view_permissions",
] as const satisfies readonly Leaf[];
export type FastPathIntent = (typeof FAST_PATH_INTENTS)[number];

export const isFastPathIntent = (intent: string): intent is FastPathIntent => (FAST_PATH_INTENTS as readonly string[]).includes(intent);

/**
 * Words that mean the user wants more than the template gives: a judgement, a comparison, a
 * condition, a time range. TODO(tuning): extend from real prompts; erring towards the LLM is safe.
 */
const NEEDS_REASONING =
  /\b(enough|afford|cover|should|would|could|why|compare[sd]?|versus|vs|than|if|worth|predict|forecast|will|after|before|since|rent|bills?|budget|explain|means?|change[sd]?|trend|average|yesterday|last (?:week|month|year)|go(?:ing)? (?:up|down)|all (?:my|of my) (?:wallets|accounts)|other accounts?)\b|%/i;

/** view_permissions covers the app's own limits; on-chain token approvals need the LLM path. */
const TOKEN_APPROVAL_WORDS = /\b(approvals?|allowances?|spenders?|approved)\b/i;

/** A tracked transaction (Rust list_tracked_transactions), the fields the history template uses. */
export interface TxSummary {
  txHash: string;
  status: string;
  createdAt: number | null;
}

export interface FastPathDeps {
  platform: Pick<Platform, "rpc" | "wallet" | "drafts" | "prices"> & Partial<Pick<Platform, "schedules">>;
  /**
   * PLACEHOLDER(tx-history-source): the app's tracked transactions for an account. Not on Platform
   * yet (Rust has list_tracked_transactions); without it view_tx_history and a status question with
   * no hash fall through.
   */
  listTransactions?: (account: string) => Promise<TxSummary[]>;
  now?: () => number;
}

export interface FastPathInput {
  intent: Leaf;
  slots: SlotValues;
  /** The user's message, only to spot questions the templates can't answer. Never sent anywhere. */
  text: string;
  ctx: HarnessContext | null;
  config: SecurityConfig;
}

export type FallthroughReason = "disabled" | "not_fast_path" | "needs_reasoning" | "unsupported_value" | "source_unavailable";

export type FastPathResult =
  | { kind: "answer"; intent: FastPathIntent; text: string }
  | { kind: "fallthrough"; reason: FallthroughReason }
  | { kind: "error"; intent: FastPathIntent; text: string };

/** Fills {name} placeholders. Unknown names stay as they are (a test checks every template is filled). */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? String(values[k]) : m));
}

const fallthrough = (reason: FallthroughReason): FastPathResult => ({ kind: "fallthrough", reason });

export async function runFastPath(deps: FastPathDeps, input: FastPathInput): Promise<FastPathResult> {
  if (!pipelineOptions(input.config).fastPath) return fallthrough("disabled");
  const intent = input.intent;
  if (!isFastPathIntent(intent)) return fallthrough("not_fast_path");
  if (NEEDS_REASONING.test(input.text)) return fallthrough("needs_reasoning");

  const answer = (text: string): FastPathResult => ({ kind: "answer", intent, text });
  const chain = getChain(SEPOLIA);
  const rpc = createPlatformRpcClient(deps.platform.rpc);
  const tools = new Map<string, ToolDefinition>(
    [...createReadTools({ platform: deps.platform, getRpc: () => rpc }), ...createInfoTools({ platform: { prices: deps.platform.prices, web: { search: async () => [] } } })].map(
      (t) => [t.name, t],
    ),
  );
  const tool = async (name: string, args: unknown): Promise<unknown> => {
    const t = tools.get(name)!;
    return t.run(t.args.parse(args));
  };

  try {
    switch (intent) {
      case "get_wallet_address":
        return input.ctx ? answer(fill(T.address, { address: getAddress(input.ctx.from), wallet: input.ctx.wallet })) : answer(T.no_account);

      case "check_balance":
      case "view_token_holdings": {
        if (!input.ctx) return answer(T.no_account);
        const tokenText = input.slots.token?.value;
        if (tokenText !== undefined || intent === "check_balance") {
          const token = tokenText === undefined ? verifiedToken("ETH") : verifiedToken(tokenText);
          if (!token) return fallthrough("unsupported_value");
          const r = (await tool("chain.getBalance", { account: input.ctx.from, ...(token.address === "ETH" ? {} : { token: token.address }) })) as {
            rawAmount: string;
            decimals: number;
          };
          return answer(fill(T.balance, { amount: formatAbout(BigInt(r.rawAmount), r.decimals), symbol: token.symbol, account: shortAddress(input.ctx.from) }));
        }
        return answer(await holdings(rpc, chain, input.ctx.from));
      }

      case "check_tx_status": {
        let hash = input.slots.tx_hash?.value;
        if (hash === undefined) {
          if (!deps.listTransactions || !input.ctx) return fallthrough("source_unavailable");
          const latest = (await deps.listTransactions(input.ctx.from)).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
          if (!latest) return answer(T.history_empty);
          hash = latest.txHash;
        }
        if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return fallthrough("unsupported_value");
        const s = (await tool("chain.getTxStatus", { hash })) as {
          outcome: keyof typeof T.tx_status;
          confirmations: number;
          required: number;
          blockNumber: string | null;
          receipt: { feeEth: string } | null;
        };
        const template = T.tx_status[s.outcome] ?? T.tx_status.unknown;
        const fee = s.receipt ? fill(T.tx_fee, { fee: s.receipt.feeEth }) : "";
        return answer(fill(template, { tx: shortHash(hash), block: s.blockNumber ?? "?", confirmations: s.confirmations, required: s.required, fee }));
      }

      case "view_tx_history": {
        if (!input.ctx) return answer(T.no_account);
        if (!deps.listTransactions) return fallthrough("source_unavailable");
        const txs = (await deps.listTransactions(input.ctx.from)).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 5);
        if (!txs.length) return answer(T.history_empty);
        const lines = txs.map((t) => fill(T.history_line, { tx: shortHash(t.txHash), status: t.status, when: t.createdAt ? ` (${day(t.createdAt)})` : "" }));
        return answer(fill(T.history, { lines: lines.join("\n") }));
      }

      case "get_price": {
        const symbol = (input.slots.token?.value ?? "").trim().toUpperCase();
        const fiat = input.slots.fiat?.value?.trim().toLowerCase();
        if (!(PRICE_SYMBOLS as readonly string[]).includes(symbol) || (fiat && fiat !== "usd")) return fallthrough("unsupported_value");
        const p = (await tool("price.get", { symbol })) as { usd: string | null; stale: boolean; source: string; ageSeconds: number | null };
        if (p.source === "peg") return answer(fill(T.price_peg, { symbol }));
        if (p.usd === null) return answer(fill(T.price_none, { symbol }));
        const price = usd(Number(p.usd));
        return answer(p.stale ? fill(T.price_stale, { symbol, price, age: age(p.ageSeconds) }) : fill(T.price, { symbol, price }));
      }

      case "get_network_info": {
        const chainId = Number(fromQuantity(await rpc.request<string>("eth_chainId", [])));
        if (chainId !== chain.numericId) return answer(fill(T.network_wrong, { chainId }));
        const block = await rpc.request<{ number: string; baseFeePerGas?: string }>("eth_getBlockByNumber", ["latest", false]);
        const base = block.baseFeePerGas ? fromQuantity(block.baseFeePerGas) : 0n;
        const gwei = Number(base) / 1e9;
        return answer(fill(T.network, { chainId, block: fromQuantity(block.number).toString(), level: gasLevel(gwei), gwei: gwei < 0.01 ? "<0.01" : gwei.toFixed(2) }));
      }

      case "view_schedules": {
        if (!deps.platform.schedules) return fallthrough("source_unavailable");
        const list = await deps.platform.schedules.list();
        const mine = input.ctx ? list.filter((s) => s.account.toLowerCase() === input.ctx!.from.toLowerCase()) : list;
        if (!mine.length) return answer(T.schedules_empty);
        const lines = mine.map((s) =>
          fill(T.schedule_line, {
            amount: formatAbout(BigInt(s.amountWei), 18),
            recipient: shortAddress(s.recipient),
            recurrence: s.recurrence,
            status: s.status,
            next: s.nextRunAt ? fill(T.schedule_next, { date: day(s.nextRunAt) }) : "",
          }),
        );
        return answer(fill(T.schedules, { count: mine.length, s: mine.length === 1 ? "" : "s", lines: lines.join("\n") }));
      }

      case "view_permissions": {
        if (TOKEN_APPROVAL_WORDS.test(input.text)) return fallthrough("unsupported_value");
        const p = input.config.policy;
        const chains = p.allowedChainIds.map((id) => Object.values(CHAINS).find((c) => c.numericId === id)?.name ?? `chain ${id}`).join(", ");
        return answer(
          fill(T.permissions, {
            maxValueEth: p.maxValueEth,
            chains,
            contracts: p.allowContractCalls ? T.permissions_contracts_on : T.permissions_contracts_off,
            signed: p.approval ? T.permissions_signed : T.permissions_unsigned,
          }).trim(),
        );
      }
    }
  } catch {
    return { kind: "error", intent, text: T.unavailable };
  }
}

/** ETH plus every verified ERC-20 with a non-zero balance (one multicall). */
async function holdings(rpc: ReturnType<typeof createPlatformRpcClient>, chain: ChainConfig, account: string): Promise<string> {
  const erc20 = TOKENS.filter((t) => t.address !== "0x0000000000000000000000000000000000000000");
  const [eth, tokens] = await Promise.all([getEthBalance(rpc, account), getTokenBalances({ rpc, chain }, account, erc20.map((t) => t.address))]);
  const lines: string[] = [];
  if (eth > 0n) lines.push(fill(T.holdings_line, { amount: formatAbout(eth, 18), symbol: "ETH" }));
  for (const t of erc20) {
    const raw = tokens.get(t.address.toLowerCase());
    if (raw) lines.push(fill(T.holdings_line, { amount: formatAbout(raw, t.decimals), symbol: t.symbol }));
  }
  const acct = shortAddress(account);
  return lines.length ? fill(T.holdings, { account: acct, lines: lines.join("\n") }) : fill(T.holdings_empty, { account: acct });
}

/** TODO(tuning): Sepolia base-fee bands in gwei. */
export function gasLevel(gwei: number): "low" | "normal" | "high" {
  return gwei < 2 ? "low" : gwei < 20 ? "normal" : "high";
}

const shortHash = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const age = (s: number | null) => (s === null ? "a while" : s < 120 ? `${s} seconds` : `${Math.round(s / 60)} minutes`);
