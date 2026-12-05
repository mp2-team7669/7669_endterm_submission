/**
 * Multi-Task Planning Types & Pure Normalization Helpers for PAWS Production v2.
 */
import type { ChainKey } from "./arithmeticLayer";
import type { Leaf } from "../../schemas/intent";

export type PlanOpType =
  | "send"
  | "swap"
  | "approve"
  | "revoke"
  | "broadcast_contacts"
  | "split_send"
  | "query_balance"
  | "query_portfolio"
  | "tx_history"
  | "tx_status"
  | "gas_check"
  | "view_contacts"
  | "wallet_address"
  | "view_schedules"
  | "view_allowances"
  | "view_nfts"
  | "network_info"
  | "web_search"
  | "price_lookup"
  | "schedule"
  | "rebalance"
  | "calculate"
  | "educational";

export interface ExecutionQueueStage {
  stage: number;
  mode: "parallel" | "series";
  stepIds: string[];
  summary?: string;
}

export interface PlanStepSpec {
  stepId: string;
  op: PlanOpType;
  executionGroup: "parallel" | "sequential";
  queueStage?: number;
  dependsOn?: string[];
  chain?: ChainKey;
  chainRef?: string;
  recipientRef?: string;
  recipientNameRef?: string;
  recipientLabel?: string;
  recipientRefs?: string[];
  tokenRef?: string;
  fromTokenRef?: string;
  toTokenRef?: string;
  txHashRef?: string;
  limitRef?: string;
  tokenRefs?: string[];
  allChains?: boolean;
  rankByUsd?: boolean;
  searchQuery?: string;
  formula?: string;
  recurrence?: string;
  startLocal?: string;
  maxPayments?: number;
  replyHint?: string;
  amountExpr?: {
    kind: string;
    amtRef?: string;
    formula?: string;
    pct?: number;
    pctRef?: string;
    fromStepId?: string;
    outTokenRef?: string;
    targetRef?: string;
    optAPctRef?: string;
    optB?: string;
  };
  rawClause: string;
}

export interface MultiTaskPlan {
  mode: "consecutive" | "batch" | "mixed";
  steps: PlanStepSpec[];
  executionQueue?: ExecutionQueueStage[];
  summaryNote?: string;
}

export function resolveOrderedTokenRef(
  ref: string | undefined,
  tokensOrdered: readonly string[],
  fallback?: string,
): string | undefined {
  if (!ref) return fallback;
  const trimmed = ref.trim().toUpperCase();
  const m = /^<TOKEN_(\d+)>$/.exec(trimmed);
  if (m) {
    const idx = parseInt(m[1]!, 10) - 1;
    if (idx >= 0 && idx < tokensOrdered.length) return tokensOrdered[idx]!.toUpperCase();
    return fallback;
  }
  return trimmed;
}

const WORD_NUMS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100,
  half: 0.5, quarter: 0.25,
};

export function extractRatioWeights(text: string): number[] | null {
  const m = /\b(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)(?:\s*:\s*(\d+(?:\.\d+)?))?(?:\s*:\s*(\d+(?:\.\d+)?))?\b/.exec(text);
  if (m) {
    return [m[1], m[2], m[3], m[4]].filter((x): x is string => Boolean(x)).map((x) => parseFloat(x));
  }
  const pctSplit = /\b(\d{1,2})\s*\/\s*(\d{1,2})(?:\s*\/\s*(\d{1,2}))?\b/.exec(text);
  if (pctSplit && !/\b(?:50\s*\/\s*50|60\s*\/\s*40)\s+rebalance\b/i.test(text) && /\b(?:split|divide|ratio|share)\b/i.test(text)) {
    const nums = [pctSplit[1], pctSplit[2], pctSplit[3]].filter((x): x is string => Boolean(x)).map((x) => parseFloat(x));
    if (nums.length >= 2) return nums;
  }
  return null;
}

export function extractFirstWordOrDigitAmount(text: string): string | null {
  const decWord = /\b(zero|one|two|three|four|five|six|seven|eight|nine)\s+point\s+(zero|one|two|three|four|five|six|seven|eight|nine)(?:\s+(zero|one|two|three|four|five|six|seven|eight|nine))?\b/i.exec(text);
  if (decWord) {
    const a = WORD_NUMS[decWord[1]!.toLowerCase()] ?? 0;
    const b = WORD_NUMS[decWord[2]!.toLowerCase()] ?? 0;
    const c = decWord[3] ? WORD_NUMS[decWord[3]!.toLowerCase()] : undefined;
    return c !== undefined ? `${a}.${b}${c}` : `${a}.${b}`;
  }
  const num = /\b(\d+(?:,\d{3})*(?:\.\d+)?)\b/.exec(text);
  if (num) return num[1]!.replace(/,/g, "");
  for (const [w, val] of Object.entries(WORD_NUMS)) {
    if (w === "half" || w === "quarter") continue;
    if (new RegExp(`\\b${w}\\b`, "i").test(text)) return String(val);
  }
  return null;
}

export function stepOpToLeafIntent(op: string): Leaf {
  switch (op) {
    case "send":
    case "broadcast_contacts":
    case "split_send":
      return "send_crypto";
    case "swap":
    case "rebalance":
      return "swap_tokens";
    case "approve":
      return "grant_token_approval";
    case "revoke":
      return "revoke_permission";
    case "query_balance":
    case "calculate":
      return "check_balance";
    case "query_portfolio":
      return "view_portfolio";
    case "tx_history":
      return "view_tx_history";
    case "tx_status":
      return "check_tx_status";
    case "gas_check":
    case "network_info":
      return "get_network_info";
    case "view_contacts":
      return "view_contact";
    case "wallet_address":
      return "get_wallet_address";
    case "view_schedules":
      return "view_schedules";
    case "view_allowances":
      return "view_permissions";
    case "view_nfts":
      return "view_nfts";
    case "web_search":
      return "get_crypto_news";
    case "price_lookup":
      return "get_price";
    case "schedule":
      return "create_schedule";
    default:
      return "educational_query";
  }
}

export function normalizeLlmPlanSteps(rawSteps: unknown, maskedFallback: string): PlanStepSpec[] {
  if (!Array.isArray(rawSteps)) return [];
  const opAlias: Record<string, PlanOpType> = {
    send: "send", transfer: "send", send_crypto: "send", pay: "send",
    swap: "swap", swap_tokens: "swap", exchange: "swap", convert: "swap",
    approve: "approve", approve_token: "approve",
    revoke: "revoke", revoke_approval: "revoke", revoke_permission: "revoke",
    schedule: "schedule", create_schedule: "schedule",
    split_send: "split_send", split: "split_send", divide: "split_send", divide_send: "split_send",
    broadcast_contacts: "broadcast_contacts", broadcast: "broadcast_contacts",
    query_balance: "query_balance", balance: "query_balance", balances: "query_balance", check_balance: "query_balance",
    query_portfolio: "query_portfolio", portfolio: "query_portfolio", holdings: "query_portfolio",
    price_lookup: "price_lookup", price: "price_lookup", get_price: "price_lookup",
    tx_history: "tx_history", transactions: "tx_history", get_transactions: "tx_history", view_tx_history: "tx_history",
    tx_status: "tx_status", transaction_status: "tx_status", check_tx_status: "tx_status",
    gas_check: "gas_check", gas: "gas_check", check_gas: "gas_check",
    view_contacts: "view_contacts", contacts: "view_contacts", view_contact: "view_contacts",
    wallet_address: "wallet_address", get_wallet_address: "wallet_address",
    view_schedules: "view_schedules", schedules: "view_schedules",
    view_allowances: "view_allowances", allowances: "view_allowances", view_permissions: "view_allowances",
    view_nfts: "view_nfts", nfts: "view_nfts",
    network_info: "network_info", network: "network_info",
    web_search: "web_search", search: "web_search", news: "web_search", crypto_news: "web_search", get_crypto_news: "web_search",
    calculate: "calculate", calc: "calculate", math: "calculate", compute_math: "calculate", arithmetic: "calculate",
    rebalance: "rebalance", educational: "educational",
  };
  return rawSteps.map((s: any, idx: number) => {
    const rawOp = String(s?.op ?? s?.action ?? s?.operation ?? s?.type ?? "educational").toLowerCase().trim();
    const mappedOp = opAlias[rawOp] ?? (rawOp as PlanOpType);
    const recRefs = Array.isArray(s?.recipientRefs) ? s.recipientRefs : Array.isArray(s?.recipients) ? s.recipients : undefined;
    const amtExpr = s?.amountExpr ?? (s?.amount !== undefined && s?.amount !== null ? { kind: "literal", amtRef: String(s.amount) } : { kind: "literal" });
    const rawMax = s?.maxPayments ?? s?.times ?? s?.payments ?? s?.count;
    const parsedMax = Number(rawMax);
    return {
      ...s,
      stepId: String(s?.stepId || s?.id || `s${idx + 1}`),
      op: mappedOp,
      executionGroup: s?.executionGroup === "parallel" ? "parallel" : "sequential",
      rawClause: String(s?.rawClause || s?.clause || s?.description || maskedFallback),
      ...(s?.recipientRef ?? s?.recipient ?? s?.to ?? s?.address ? { recipientRef: s?.recipientRef ?? s?.recipient ?? s?.to ?? s?.address } : {}),
      ...(s?.recipientNameRef ?? s?.recipientName ?? s?.name ? { recipientNameRef: s?.recipientNameRef ?? s?.recipientName ?? s?.name } : {}),
      ...(recRefs ? { recipientRefs: recRefs } : {}),
      ...(s?.tokenRef ?? s?.token ? { tokenRef: s?.tokenRef ?? s?.token } : {}),
      ...(s?.fromTokenRef ?? s?.fromToken ?? s?.from_token ? { fromTokenRef: s?.fromTokenRef ?? s?.fromToken ?? s?.from_token } : {}),
      ...(s?.toTokenRef ?? s?.toToken ?? s?.to_token ? { toTokenRef: s?.toTokenRef ?? s?.toToken ?? s?.to_token } : {}),
      ...(s?.chainRef ?? s?.chain ?? s?.network ? { chainRef: s?.chainRef ?? s?.chain ?? s?.network } : {}),
      ...(s?.limitRef ?? (s?.limit !== undefined ? String(s.limit) : undefined) ? { limitRef: s?.limitRef ?? String(s.limit) } : {}),
      ...(s?.searchQuery ?? s?.query ?? s?.topic ? { searchQuery: s?.searchQuery ?? s?.query ?? s?.topic } : {}),
      ...(s?.recurrence ? { recurrence: String(s.recurrence) } : {}),
      ...(s?.startLocal ?? s?.startTime ?? s?.start_time ? { startLocal: String(s?.startLocal ?? s?.startTime ?? s?.start_time) } : {}),
      maxPayments: Number.isInteger(parsedMax) && parsedMax > 0 ? parsedMax : undefined,
      amountExpr: amtExpr,
    } as PlanStepSpec;
  });
}
