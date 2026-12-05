/**
 * Multi-Task Planning Types & Pure Normalization Helpers for PAWS Production v2.
 */
import type { ChainKey } from "./arithmeticLayer";
import type { Leaf } from "../../schemas/intent";
import { VAULT_REF_IN_TEXT } from "./entities";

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
  | "educational"
  | "payment_link";

export interface ExecutionQueueStage {
  stage: number;
  mode: "parallel" | "series";
  stepIds: string[];
  summary?: string;
}

export interface PlanStepSpec {
  stepId: string;
  op: PlanOpType;
  /** The attached document this step uses (spec document-attachments §6); checked by documents/checks.ts. */
  docRef?: string;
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
  const m = /^(?:<TOKEN_(\d+)>|TOKEN_(\d+))$/.exec(trimmed);
  const num = m?.[1] ?? m?.[2];
  if (num) {
    const idx = parseInt(num, 10) - 1;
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
    case "payment_link":
      return "create_payment_link";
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
  const BARE_REF_RE = /^(TOKEN|PERSON|AMT|ENS)_(\d+)$/;
  const restoreRef = (v: unknown): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    if (!t) return undefined;
    return BARE_REF_RE.test(t) ? `<${t}>` : t;
  };
  return rawSteps.map((s: any, idx: number) => {
    const rawOp = String(s?.op ?? s?.action ?? s?.operation ?? s?.type ?? "educational").toLowerCase().trim();
    const mappedOp = opAlias[rawOp] ?? (rawOp as PlanOpType);
    const recRefsRaw = Array.isArray(s?.recipientRefs) ? s.recipientRefs : Array.isArray(s?.recipients) ? s.recipients : undefined;
    const recRefs = recRefsRaw?.map((r: unknown) => restoreRef(r) ?? String(r));
    const rawAmtExpr = s?.amountExpr ?? (s?.amount !== undefined && s?.amount !== null ? { kind: "literal", amtRef: String(s.amount) } : { kind: "literal" });
    const amtExpr = rawAmtExpr && typeof rawAmtExpr === "object"
      ? {
          ...rawAmtExpr,
          ...(rawAmtExpr.amtRef !== undefined ? { amtRef: restoreRef(rawAmtExpr.amtRef) ?? rawAmtExpr.amtRef } : {}),
          ...(rawAmtExpr.pctRef !== undefined ? { pctRef: restoreRef(rawAmtExpr.pctRef) ?? rawAmtExpr.pctRef } : {}),
          ...(rawAmtExpr.targetRef !== undefined ? { targetRef: restoreRef(rawAmtExpr.targetRef) ?? rawAmtExpr.targetRef } : {}),
          ...(rawAmtExpr.outTokenRef !== undefined ? { outTokenRef: restoreRef(rawAmtExpr.outTokenRef) ?? rawAmtExpr.outTokenRef } : {}),
        }
      : rawAmtExpr;
    const rawMax = s?.maxPayments ?? s?.times ?? s?.payments ?? s?.count;
    const parsedMax = Number(rawMax);
    const recRef = restoreRef(s?.recipientRef ?? s?.recipient ?? s?.to ?? s?.address);
    const recNameRef = restoreRef(s?.recipientNameRef ?? s?.recipientName ?? s?.name);
    const tokRef = restoreRef(s?.tokenRef ?? s?.token);
    const fromTokRef = restoreRef(s?.fromTokenRef ?? s?.fromToken ?? s?.from_token);
    const toTokRef = restoreRef(s?.toTokenRef ?? s?.toToken ?? s?.to_token);
    const limRef = restoreRef(s?.limitRef ?? (s?.limit !== undefined ? String(s.limit) : undefined));
    return {
      ...s,
      stepId: String(s?.stepId || s?.id || `s${idx + 1}`),
      op: mappedOp,
      executionGroup: s?.executionGroup === "parallel" ? "parallel" : "sequential",
      rawClause: String(s?.rawClause || s?.clause || s?.description || maskedFallback),
      ...(recRef ? { recipientRef: recRef } : {}),
      ...(recNameRef ? { recipientNameRef: recNameRef } : {}),
      ...(recRefs ? { recipientRefs: recRefs } : {}),
      ...(tokRef ? { tokenRef: tokRef } : {}),
      ...(fromTokRef ? { fromTokenRef: fromTokRef } : {}),
      ...(toTokRef ? { toTokenRef: toTokRef } : {}),
      ...(s?.chainRef ?? s?.chain ?? s?.network ? { chainRef: s?.chainRef ?? s?.chain ?? s?.network } : {}),
      ...(limRef ? { limitRef: limRef } : {}),
      ...(s?.searchQuery ?? s?.query ?? s?.topic ? { searchQuery: s?.searchQuery ?? s?.query ?? s?.topic } : {}),
      ...(s?.recurrence ? { recurrence: String(s.recurrence) } : {}),
      ...(s?.startLocal ?? s?.startTime ?? s?.start_time ? { startLocal: String(s?.startLocal ?? s?.startTime ?? s?.start_time) } : {}),
      maxPayments: Number.isInteger(parsedMax) && parsedMax > 0 ? parsedMax : undefined,
      docRef: typeof s?.docRef === "string" ? s.docRef : undefined,
      amountExpr: amtExpr,
    } as PlanStepSpec;
  });
}

/**
 * The ops runMultiTaskAndArithmeticOverTor (turnV2.ts) has a handler for. A step with any other op used to pass
 * through the loop with no output, no error and no trace, so the turn silently lost a task; planGate refuses it.
 * Keep in step with the `step.op === ...` branches of that loop.
 */
export const HANDLED_PLAN_OPS: ReadonlySet<string> = new Set<PlanOpType>([
  "web_search", "educational", "schedule", "query_balance", "query_portfolio", "calculate", "tx_history", "price_lookup",
  "gas_check", "network_info", "view_contacts", "wallet_address", "view_schedules", "view_allowances", "split_send",
  "broadcast_contacts", "send", "swap", "rebalance", "payment_link",
]);

/** Ops that prepare something to sign (or a schedule form); every other handled op is an info step. */
export const ACTION_PLAN_OPS: ReadonlySet<string> = new Set<PlanOpType>(["send", "swap", "rebalance", "split_send", "broadcast_contacts", "schedule"]);

/** A clause that asks for something (an action or a read), as opposed to filler such as "thanks" or "pls". */
const TASK_WORD =
  /\b(?:send|sending|transfer|pay|swap|convert|trade|buy|sell|approve|revoke|schedule|split|divide|distribute|rebalance|check|show|get|fetch|list|view|tell|find|search|look|explain|what|who|how|balance|price|news|gas|history|transactions?|contacts?|portfolio|allowances?|address)\b/i;

export type PlanGate = { ok: true } | { ok: false; rule: "plan.empty" | "plan.unsupported_step" | "plan.incomplete"; text: string };

/**
 * Deterministic checks on the planner's steps before any step runs (the model proposes, code decides):
 * - a plan with no steps is refused (a reply of the wrong shape used to become an empty plan);
 * - every op must have a handler in the executor;
 * - for a request the classifier found consecutive, the plan needs at least one step per task clause of the user's
 *   own words (`clauses` = the classifier's split of the raw message), so a dropped task asks instead of going on.
 */
export function planGate(steps: readonly PlanStepSpec[], clauses: readonly string[], consecutive: boolean): PlanGate {
  if (steps.length === 0) return { ok: false, rule: "plan.empty", text: "I couldn't turn that into steps. Could you rephrase it, one task at a time?" };
  const unsupported = [...new Set(steps.map((s) => s.op).filter((op) => !HANDLED_PLAN_OPS.has(op)))];
  if (unsupported.length) {
    return {
      ok: false,
      rule: "plan.unsupported_step",
      text: `I can't do ${unsupported.map((op) => op.replace(/_/g, " ")).join(", ")} as part of a multi-step request yet. Ask for it on its own, or leave it out.`,
    };
  }
  const tasks = clauses.filter((c) => TASK_WORD.test(c)).length;
  if (consecutive && steps.length < tasks) {
    return {
      ok: false,
      rule: "plan.incomplete",
      text: `I found ${tasks} tasks in your message but could only plan ${steps.length} (${steps.map((s) => s.op.replace(/_/g, " ")).join(", ")}). Please send the rest as a separate message, or rephrase it.`,
    };
  }
  return { ok: true };
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The user goal the judge sees for one step: the user's own clause (from `userClauses`, the message split by code)
 * that holds the step's clause, when the step's clause is the user's words (it occurs in the raw message, at least
 * three words long); otherwise the whole message. The clause comes from the planner, so it is never trusted on its
 * own: a clause the model rewrote falls back to everything the user said, and one it shortened ("send 0.01 eth to
 * Kabir" out of "... every monday at 9am") grows back to the user's whole clause.
 */
export function stepGoal(clause: string | undefined, rawText: string, userClauses: readonly string[]): string {
  const c = squash(clause ?? "");
  if (c.split(" ").length < 3 || !squash(rawText).includes(c)) return rawText;
  return userClauses.find((u) => squash(u).includes(c))?.trim() ?? (clause ?? "").trim();
}

/** Every vault ref in a text. `<TOKEN_n>` is left out: it indexes this message's own tokens, never the vault. */
export function vaultRefsIn(text: string | null | undefined): string[] {
  return [...(text ?? "").matchAll(VAULT_REF_IN_TEXT)].map((m) => m[0]).filter((r) => !r.startsWith("<TOKEN_"));
}

/** Words that point back at an earlier turn ("send him the same amount"): only then may a plan use the session's refs. */
export const REFERS_BACK =
  /\b(?:him|her|them|he|she|they|his|their|same|again|that|those|previous(?:ly)?|last|earlier|before|above|it|usko|unko|use|wahi|wohi|vahi|isko|inko)\b/i;

export type ForeignRefField = "recipient" | "amount" | "other";
const RECIPIENT_FIELDS = new Set(["recipientRef", "recipientNameRef", "recipientRefs", "recipientLabel"]);
const AMOUNT_FIELDS = new Set(["amountExpr", "limitRef", "maxPayments"]);

/**
 * Refs in the plan that this request never showed the planner. The vault is one per session and resolves any ref it
 * ever issued, so without this a planner could name `<PERSON_1>` (an earlier turn's recipient) for "pay 0.02 eth on
 * monday" and code would fill in that person's address. `allowed`: the refs of this turn's masked message, the open
 * document's block, and the session block only when the message refers back (REFERS_BACK).
 */
export function foreignRefs(
  steps: readonly PlanStepSpec[],
  allowed: ReadonlySet<string>,
): Array<{ stepId: string; field: ForeignRefField; ref: string }> {
  const out: Array<{ stepId: string; field: ForeignRefField; ref: string }> = [];
  const walk = (stepId: string, field: ForeignRefField, v: unknown): void => {
    if (typeof v === "string") {
      for (const ref of vaultRefsIn(v)) if (!allowed.has(ref)) out.push({ stepId, field, ref });
    } else if (Array.isArray(v)) v.forEach((x) => walk(stepId, field, x));
    else if (v && typeof v === "object") Object.values(v).forEach((x) => walk(stepId, field, x));
  };
  for (const step of steps) {
    for (const [key, v] of Object.entries(step)) {
      walk(step.stepId, RECIPIENT_FIELDS.has(key) ? "recipient" : AMOUNT_FIELDS.has(key) ? "amount" : "other", v);
    }
  }
  return out;
}

export type UnsourcedField = "recipient" | "amount" | "token";

const squashWords = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}.\s]/gu, " ").replace(/\s+/g, " ").trim()} `;
/** A number as the user typed it: not part of a longer number ("0.5" is not in "10.55"). */
const hasNumber = (text: string, n: string) => new RegExp(`(?<![\\d.])${n.replace(/\./g, "\\.")}(?![\\d]|\\.\\d)`).test(text);

/**
 * Literal values in a plan's recipient, amount and token fields that the user never wrote (the model proposes, code
 * decides). `foreignRefs` checks vault refs; this checks everything else a field holds once its refs are taken out:
 * a raw address, a contact name, a number, a token symbol. A literal counts only when it is in the user's own words
 * (`userText`: the current message as typed); a token also when it is one of this message's tokens, and ETH when the
 * message names no token. Without this a planner could put `0xAttacker…` or `0.009` straight into a send, and code
 * would fill it in (docs/security audit H-1).
 */
export function unsourcedValues(
  steps: readonly PlanStepSpec[],
  userText: string,
  messageTokens: readonly string[],
): Array<{ stepId: string; field: UnsourcedField; value: string }> {
  const words = squashWords(userText);
  const tokens = new Set(messageTokens.map((t) => t.toUpperCase()));
  const out: Array<{ stepId: string; field: UnsourcedField; value: string }> = [];
  const residue = (v: string) => v.replace(VAULT_REF_IN_TEXT, " ").replace(/\{\{[^}]*\}\}/g, " ");
  const said = (v: string) => {
    const left = squashWords(residue(v)).trim();
    return !left || left.split(" ").every((w) => (/^\d+(?:\.\d+)?$/.test(w) ? hasNumber(words, w) : words.includes(` ${w} `)));
  };
  const check = (stepId: string, field: UnsourcedField, v: unknown) => {
    if (typeof v !== "string" || !v.trim()) return;
    if (field === "token") {
      const sym = residue(v).trim().toUpperCase();
      if (!sym || tokens.has(sym) || words.includes(` ${sym.toLowerCase()} `) || (sym === "ETH" && tokens.size === 0)) return;
      out.push({ stepId, field, value: v });
    } else if (!said(v)) out.push({ stepId, field, value: v });
  };
  for (const s of steps) {
    for (const v of [s.recipientRef, s.recipientNameRef, ...(s.recipientRefs ?? [])]) check(s.stepId, "recipient", v);
    const e = s.amountExpr;
    for (const v of [e?.amtRef, e?.pctRef, e?.targetRef, e?.optAPctRef, s.limitRef]) check(s.stepId, "amount", v);
    // A formula's names (ETH_BALANCE, PREV, s1) are code's; only its numbers are values.
    for (const f of [e?.formula, s.formula]) {
      for (const n of residue(f ?? "").replace(/\b[A-Za-z_][\w]*\b/g, " ").match(/\d+(?:\.\d+)?/g) ?? []) check(s.stepId, "amount", n);
    }
    for (const v of [s.tokenRef, s.fromTokenRef, s.toTokenRef, e?.outTokenRef]) check(s.stepId, "token", v);
  }
  return out;
}

/**
 * Field-level binding for plans with two or more payments: each send or schedule's recipient and amount must sit in
 * one clause of the user's own words (`clauses`, the message split by code), and that clause must hold no other
 * payment's different amount. `unsourcedValues` only proves a value was typed somewhere; this proves it was typed for
 * that recipient, so a planner can't swap "0.01 to Alice and 0.02 to Bob" around. A message the splitter can't
 * separate counts as ambiguous and is asked about, never guessed. Returns the step ids that aren't bound.
 */
export function unboundSteps(steps: readonly PlanStepSpec[], clauses: readonly string[], unmask: (v: string) => string | undefined): string[] {
  const pays = steps.filter((s) => s.op === "send" || s.op === "schedule");
  if (pays.length < 2) return [];
  const amountOf = (s: PlanStepSpec) => (s.amountExpr?.amtRef ? unmask(s.amountExpr.amtRef)?.trim() : undefined);
  const holds = (clause: string, v: string) => (/^\d+(?:\.\d+)?$/.test(v) ? hasNumber(clause, v) : clause.includes(squashWords(v)));
  const parts = clauses.map(squashWords);
  const out: string[] = [];
  for (const s of pays) {
    const recRef = s.recipientRef ?? s.recipientNameRef;
    const amt = amountOf(s);
    if (!recRef || !s.amountExpr?.amtRef) continue; // nothing to bind: a computed amount or a recipient asked for later
    const rec = unmask(recRef)?.trim();
    const others = pays.filter((o) => o !== s).map(amountOf).filter((a): a is string => Boolean(a) && a !== amt);
    const bound = rec && amt && parts.some((c) => holds(c, rec) && holds(c, amt) && !others.some((o) => holds(c, o)));
    if (!bound) out.push(s.stepId);
  }
  return out;
}

const DEFAULT_SEARCH = "ethereum crypto news";

/**
 * The query sent to the search provider for a planner's `web_search` step (audit M-2). Only token tickers are
 * filled in (`<TOKEN_n>` from this message's tokens); every other ref (a person, an address, an amount, an email, a
 * URL) is dropped, never unmasked, and so is any hex run. Without a usable query the search is generic: the user's
 * own clause is never sent in its place.
 */
export function safeSearchQuery(query: string | undefined, tokensOrdered: readonly string[]): string {
  const q = (query ?? "")
    .replace(/<TOKEN_\d+>/gi, (r) => resolveOrderedTokenRef(r, tokensOrdered) ?? " ")
    .replace(VAULT_REF_IN_TEXT, " ")
    .replace(/\{\{[^}]*\}\}/g, " ")
    .replace(/<[A-Z]+_\d+>/g, " ")
    .replace(/\b(?:0x)?[0-9a-fA-F]{20,}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140)
    .trim();
  return /\p{L}{2,}/u.test(q) ? q : DEFAULT_SEARCH;
}

/** Most payments one message may prepare, steps and split or broadcast recipients counted alike. PLACEHOLDER(plan-limits). */
export const MAX_PLAN_PAYMENTS = 5;

/** The user's own words asking to pay every saved contact (the only way to `broadcast_contacts`). */
const ALL_CONTACTS =
  /\b(?:all|every|each)\s+(?:of\s+)?(?:my\s+)?(?:saved\s+)?(?:contacts?|friends|address\s+book)\b|\b(?:everyone|everybody)\s+(?:in|on|from)\s+my\s+(?:contacts?|address\s+book)\b/i;

export type PlanScope = { ok: true } | { ok: false; rule: "plan.too_many_payments" | "plan.broadcast_not_asked"; text: string };

/**
 * What a plan may do at all, from the user's own words, before any step runs (audit M-4, M-5): no more than
 * MAX_PLAN_PAYMENTS payment steps, and `broadcast_contacts` only when the message asks to pay every saved contact.
 * The op is the model's choice; the authority to pay everyone has to be the user's.
 */
export function planScope(steps: readonly PlanStepSpec[], rawText: string): PlanScope {
  if (steps.some((s) => s.op === "broadcast_contacts") && !ALL_CONTACTS.test(rawText)) {
    return { ok: false, rule: "plan.broadcast_not_asked", text: "My plan would pay every saved contact, which you didn't ask for, so I stopped. Nothing was prepared. Please say who to pay." };
  }
  if (steps.filter((s) => ACTION_PLAN_OPS.has(s.op)).length > MAX_PLAN_PAYMENTS) {
    return { ok: false, rule: "plan.too_many_payments", text: `I can prepare at most ${MAX_PLAN_PAYMENTS} payments from one message. Please split the request.` };
  }
  return { ok: true };
}

type Unmask = (s: string | undefined) => string | undefined;

/** How a step's amount reads to the judge, in words, with refs resolved by code. */
function amountWords(a: PlanStepSpec["amountExpr"], unmask: Unmask): string | null {
  if (!a) return null;
  const v = (s: string | undefined) => unmask(s) ?? s ?? "?";
  switch (a.kind) {
    case "literal":
      return v(a.amtRef);
    case "percent_balance":
      return `${a.pct ?? v(a.pctRef ?? a.amtRef)}% of the balance`;
    case "usd_worth":
      return `$${v(a.amtRef)} worth`;
    case "leave_target":
      return `everything except ${v(a.targetRef)}`;
    case "exact_output":
      return `enough to receive ${v(a.amtRef)} ${v(a.outTokenRef)}`;
    case "proceeds":
      return `${a.pct !== undefined ? `${a.pct}% of ` : ""}the output of step ${a.fromStepId ?? "?"}`;
    case "all_balance":
    case "remainder":
      return "all of the remaining balance";
    case "formula":
      return v(a.formula);
    default:
      return a.kind;
  }
}

/**
 * The plan as the judge reads it before anything runs (consecutive requests only): one line per step, values
 * resolved by code. The planner's timing is left out: when a schedule runs comes from the user's words.
 */
export function renderPlanForJudge(steps: readonly PlanStepSpec[], unmask: Unmask, tokenOf: Unmask): string {
  const lines = steps.map((s, i) => {
    const parts: string[] = [];
    const to =
      unmask(s.recipientNameRef) ?? unmask(s.recipientRef) ?? (s.recipientRefs?.length ? s.recipientRefs.map((r) => unmask(r) ?? r).join(", ") : undefined);
    if (to) parts.push(`to ${to}`);
    const amt = amountWords(s.amountExpr, unmask);
    if (amt) parts.push(`amount ${amt}`);
    const from = tokenOf(s.fromTokenRef);
    const into = tokenOf(s.toTokenRef);
    if (from || into) parts.push(`${from ?? "?"} to ${into ?? "?"}`);
    else if (s.tokenRef) parts.push(`token ${tokenOf(s.tokenRef) ?? s.tokenRef}`);
    if (s.recurrence) parts.push(`repeats ${s.recurrence}`);
    if (s.searchQuery) parts.push(`search "${unmask(s.searchQuery) ?? s.searchQuery}"`);
    return `${i + 1}. ${s.op.replace(/_/g, " ")}${parts.length ? `: ${parts.join("; ")}` : ""}`;
  });
  return `PLANNED STEPS:\n${lines.join("\n")}`;
}
