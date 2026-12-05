/**
 * Private Zero-PII Arithmetic Layer for PAWS Production v2.
 *
 * SECURITY INVARIANT:
 *   The remote/masked LLM NEVER sees raw wallet balances, dollar portfolio totals,
 *   private allowances, or derived concrete quantities. Instead:
 *     - Outbound prompts carry symbolic placeholders only (<PERSON_1>, <TOKEN_1>, <AMT_1>, ...).
 *     - The Masked LLM emits symbolic formulas / variables in its plan.
 *     - `PrivateArithmeticEngine` resolves expressions on-device against live balances,
 *       estimated fees, slippage limits, and active user policy before `prepareDraft()`.
 */

export type ChainKey = "sepolia" | "ethereum" | "arbitrum" | "base";

export interface ChainGasSchedule {
  sendEth: number;
  approveEth: number;
  swapEth: number;
}

export const CHAIN_GAS: Record<ChainKey, ChainGasSchedule> = {
  ethereum: { sendEth: 0.001, approveEth: 0.001, swapEth: 0.003 },
  arbitrum: { sendEth: 0.0001, approveEth: 0.0001, swapEth: 0.0002 },
  base: { sendEth: 0.0001, approveEth: 0.0001, swapEth: 0.0002 },
  sepolia: { sendEth: 0.0002, approveEth: 0.0002, swapEth: 0.0005 },
};

export interface ArithmeticLedgerState {
  chains: Record<ChainKey, { eth: number; tokens: Record<string, number> }>;
  pricesUsd: Record<string, number>;
  swapFeePct: number;
  maxSlippagePct: number;
}

export type ArithmeticExpr =
  | { op: "literal"; amount: number; unit: string; chain?: ChainKey }
  | { op: "pct_of_balance"; pct: number; token: string; chain: ChainKey }
  | { op: "all_balance"; token: string; chain: ChainKey; reserveEth?: number; reserveGasCount?: { sends?: number; swaps?: number; approves?: number } }
  | { op: "rest_after_var"; varName: string; token: string; chain: ChainKey }
  | { op: "fraction_of_var"; varName: string; factor: number; unit: string }
  | { op: "split_equal"; totalExpr: ArithmeticExpr; count: number; decimals?: number }
  | { op: "split_ratio"; totalExpr: ArithmeticExpr; weights: number[]; index: number; decimals?: number }
  | { op: "fiat_to_token"; fiatUsd: number; token: string }
  | { op: "leave_target_balance"; token: string; targetRemaining: number; chain: ChainKey; reserveGasEth?: number }
  | { op: "exact_swap_input_for_output"; targetOut: number; fromToken: string; toToken: string };

export function roundDown(val: number, decimals: number): number {
  const factor = Math.pow(10, Math.min(decimals, 12));
  return Math.floor(val * factor + 1e-12) / factor;
}

export function roundUp(val: number, decimals: number): number {
  const factor = Math.pow(10, Math.min(decimals, 12));
  return Math.ceil(val * factor - 1e-12) / factor;
}

export function tokenDecimals(sym: string): number {
  const u = sym.toUpperCase();
  if (u === "USDC" || u === "USDT") return 6;
  if (u === "WBTC" || u === "BTC") return 8;
  return 18;
}

export function formatExactAmount(val: number, sym: string): string {
  const dec = Math.min(tokenDecimals(sym), 9);
  const rounded = Math.round(val * 1e12) / 1e12;
  if (Number.isInteger(rounded)) return String(rounded);
  const s = rounded.toFixed(Math.min(dec, 9)).replace(/0+$/, "").replace(/\.$/, "");
  return s || "0";
}

export class PrivateArithmeticEngine {
  private vars = new Map<string, number>();

  constructor(public ledger: ArithmeticLedgerState) {}

  setVar(name: string, val: number) {
    this.vars.set(name, val);
  }

  getChainPortfolioUsd(chain: ChainKey, state: ArithmeticLedgerState = this.ledger): number {
    const c = state.chains[chain];
    if (!c) return 0;
    let tot = c.eth * (state.pricesUsd.ETH ?? 2000);
    for (const [sym, amt] of Object.entries(c.tokens)) {
      tot += amt * (state.pricesUsd[sym.toUpperCase()] ?? 1);
    }
    return tot;
  }

  getTotalPortfolioUsd(state: ArithmeticLedgerState = this.ledger): number {
    return (Object.keys(state.chains) as ChainKey[]).reduce((acc, ch) => acc + this.getChainPortfolioUsd(ch, state), 0);
  }

  getEthSharePct(state: ArithmeticLedgerState = this.ledger): { ethUsd: number; totalUsd: number; ethPct: number; stablePct: number } {
    let ethUsd = 0;
    let totalUsd = 0;
    const ethPx = state.pricesUsd.ETH ?? 2000;
    for (const ch of Object.keys(state.chains) as ChainKey[]) {
      const c = state.chains[ch];
      ethUsd += c.eth * ethPx;
      totalUsd += c.eth * ethPx;
      for (const [sym, amt] of Object.entries(c.tokens)) {
        totalUsd += amt * (state.pricesUsd[sym.toUpperCase()] ?? 1);
      }
    }
    const ethPct = totalUsd > 0 ? (ethUsd / totalUsd) * 100 : 0;
    return { ethUsd, totalUsd, ethPct, stablePct: 100 - ethPct };
  }

  requiredInputForExactOutput(targetOut: number, fromToken: string, toToken: string): number {
    const pIn = this.ledger.pricesUsd[fromToken.toUpperCase()] ?? 1;
    const pOut = this.ledger.pricesUsd[toToken.toUpperCase()] ?? 1;
    const rate = pIn / Math.max(pOut, 1e-9);
    const rawIn = targetOut / (rate * (1 - this.ledger.swapFeePct));
    return roundUp(rawIn, tokenDecimals(fromToken));
  }

  quoteSwapMath(amountIn: number, fromToken: string, toToken: string, chain: ChainKey): {
    amountOut: number;
    minOut: number;
    gasEth: number;
  } {
    const pIn = this.ledger.pricesUsd[fromToken.toUpperCase()] ?? 1;
    const pOut = this.ledger.pricesUsd[toToken.toUpperCase()] ?? 1;
    const netIn = amountIn * (1 - this.ledger.swapFeePct);
    const rawOut = (netIn * pIn) / Math.max(pOut, 1e-9);
    const decOut = Math.min(tokenDecimals(toToken), 8);
    const amountOut = roundDown(rawOut, decOut);
    const minOut = roundDown(amountOut * (1 - this.ledger.maxSlippagePct), decOut);
    return { amountOut, minOut, gasEth: CHAIN_GAS[chain].swapEth };
  }

  solveRebalanceSwapEthToUsdc(targetEthShare: number, chain: ChainKey = "sepolia"): {
    swapEthAmount: number;
    expectedUsdcOut: number;
    gasEth: number;
  } {
    const P = this.ledger.pricesUsd.ETH ?? 2000;
    const f = this.ledger.swapFeePct;
    const g = CHAIN_GAS[chain].swapEth;
    const ethUsdStart = this.getEthSharePct().ethUsd;
    const totalStart = this.getTotalPortfolioUsd();
    const num = ethUsdStart - g * P - targetEthShare * (totalStart - g * P);
    const den = P * (1 - targetEthShare * f);
    const X = Math.max(0, num / Math.max(den, 1e-9));
    const swapEthAmount = roundDown(X, 9);
    const q = this.quoteSwapMath(swapEthAmount, "ETH", "USDC", chain);
    return { swapEthAmount, expectedUsdcOut: q.amountOut, gasEth: g };
  }
}

/**
 * Safe recursive-descent arithmetic evaluator over numeric literals and named variables
 * (e.g. ETH_BALANCE, USDC_BALANCE, PORTFOLIO_USD, ETH_PRICE_USD, s1, PREV). Never uses eval().
 */
export function evaluateArithmeticExpression(
  rawExpr: string,
  vars: Record<string, number>,
): { ok: true; value: number } | { ok: false; error: string } {
  const upperVars: Record<string, number> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (typeof v === "number" && Number.isFinite(v)) upperVars[k.toUpperCase()] = v;
  }

  type Tok = { kind: "num"; val: number } | { kind: "id"; name: string } | { kind: "op"; ch: string };
  const toks: Tok[] = [];
  let idx = 0;
  const s = rawExpr.trim();
  while (idx < s.length) {
    const ch = s[idx]!;
    if (/\s/.test(ch)) { idx++; continue; }
    if (/[0-9.]/.test(ch)) {
      const m = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(idx));
      if (!m) return { ok: false, error: `Invalid number near "${s.slice(idx, idx + 12)}"` };
      toks.push({ kind: "num", val: parseFloat(m[0]) });
      idx += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(idx))!;
      toks.push({ kind: "id", name: m[0] });
      idx += m[0].length;
      continue;
    }
    if ("+-*/%^()".includes(ch)) {
      toks.push({ kind: "op", ch });
      idx++;
      continue;
    }
    return { ok: false, error: `Unsupported character "${ch}" in expression` };
  }
  if (!toks.length) return { ok: false, error: "Empty arithmetic expression" };

  let pos = 0;
  const peek = () => toks[pos];
  const consume = () => toks[pos++];

  const parseExpr = (): number => parseAddSub();
  const parseAddSub = (): number => {
    let left = parseMulDiv();
    while (peek()?.kind === "op" && (peek() as { kind: "op"; ch: string }).ch.match(/^[+-]$/)) {
      const op = (consume() as { kind: "op"; ch: string }).ch;
      const right = parseMulDiv();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };
  const parseMulDiv = (): number => {
    let left = parsePow();
    while (peek()?.kind === "op" && (peek() as { kind: "op"; ch: string }).ch.match(/^[*/%]$/)) {
      const op = (consume() as { kind: "op"; ch: string }).ch;
      const right = parsePow();
      if ((op === "/" || op === "%") && Math.abs(right) < 1e-15) {
        throw new Error("Division by zero");
      }
      left = op === "*" ? left * right : op === "/" ? left / right : left % right;
    }
    return left;
  };
  const parsePow = (): number => {
    const base = parseUnary();
    if (peek()?.kind === "op" && (peek() as { kind: "op"; ch: string }).ch === "^") {
      consume();
      return Math.pow(base, parsePow());
    }
    return base;
  };
  const parseUnary = (): number => {
    if (peek()?.kind === "op" && ((peek() as { kind: "op"; ch: string }).ch === "-" || (peek() as { kind: "op"; ch: string }).ch === "+")) {
      const op = (consume() as { kind: "op"; ch: string }).ch;
      return op === "-" ? -parseUnary() : parseUnary();
    }
    return parsePrimary();
  };
  const parsePrimary = (): number => {
    const t = consume();
    if (!t) throw new Error("Unexpected end of expression");
    if (t.kind === "num") return t.val;
    if (t.kind === "id") {
      const key = t.name.toUpperCase();
      if (!(key in upperVars)) throw new Error(`Unknown variable "${t.name}"`);
      return upperVars[key]!;
    }
    if (t.kind === "op" && t.ch === "(") {
      const v = parseExpr();
      const close = consume();
      if (!close || close.kind !== "op" || close.ch !== ")") throw new Error("Missing closing parenthesis");
      return v;
    }
    throw new Error(`Unexpected token "${t.ch}"`);
  };

  try {
    const value = parseExpr();
    if (pos < toks.length) return { ok: false, error: "Unexpected trailing tokens in expression" };
    if (!Number.isFinite(value)) return { ok: false, error: "Result is not finite" };
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Fallback parser turning simple natural-language balance arithmetic
 * (e.g. "multiply my eth balance by 2 and then subtract 5 from it") into a variable formula.
 */
export function parseNaturalArithmeticFormula(clause: string, defaultToken = "ETH"): string | null {
  const txt = clause.trim();
  const tokM = /\b(ETH|USDC|USDT|DAI|WBTC|WETH|LINK|UNI|SOL|ARB)\b/i.exec(txt);
  const sym = (tokM?.[1] ?? defaultToken).toUpperCase();
  const baseVar = /\bportfolio\b/i.test(txt) ? "PORTFOLIO_USD" : `${sym}_BALANCE`;

  const parts = txt.split(/\b(?:and\s+then|then|and)\b|,/i).map((p) => p.trim()).filter(Boolean);
  let acc: string | null = null;
  for (const part of parts) {
    const target: string = acc ?? baseVar;
    let m: RegExpExecArray | null;
    if ((m = /\b(?:multiply|times)\b.*?\bby\s+(\d+(?:\.\d+)?)\b/i.exec(part))) {
      acc = `(${target} * ${m[1]})`;
    } else if ((m = /\bdivide\b.*?\bby\s+(\d+(?:\.\d+)?)\b/i.exec(part))) {
      acc = `(${target} / ${m[1]})`;
    } else if ((m = /\badd\s+(\d+(?:\.\d+)?)\s+to\b/i.exec(part)) || (m = /\bplus\s+(\d+(?:\.\d+)?)\b/i.exec(part))) {
      acc = `(${target} + ${m[1]})`;
    } else if ((m = /\bsubtract\s+(\d+(?:\.\d+)?)\s+from\b/i.exec(part)) || (m = /\bminus\s+(\d+(?:\.\d+)?)\b/i.exec(part))) {
      acc = `(${target} - ${m[1]})`;
    }
  }
  return acc;
}
