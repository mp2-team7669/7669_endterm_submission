/**
 * DEX aggregator for Ethereum Sepolia (port of swap_test's backend/quotes.py).
 *
 * 1. Builds candidate routes across every venue in sepolia.json:
 *    - Uniswap V3: every fee tier direct, plus 2-hop via WETH
 *    - Uniswap-V2-style routers: direct, plus 2-hop via the router's WETH
 *    - WETH9 wrap/unwrap for ETH <-> WETH (1:1)
 * 2. Quotes all candidates in one Multicall3 eth_call (per-call fallback if that fails).
 * 3. Picks the highest output (ties: lower gas).
 * 4. Builds calldata for exactly that route, with an integer slippage floor and a deadline.
 * 5. Reads balance + allowance (to every venue's router, alongside the quotes); approvals are exact (never uint256.max).
 *
 * Without a reachable RPC there is no quote at all: nothing here estimates offline.
 */
import {
  decodeFunctionResult,
  encodeFunctionData,
  encodePacked,
  getAddress,
  parseAbi,
  parseUnits,
  formatUnits,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { isUnverified, UNVERIFIED_MESSAGE } from "../verify/unverified";
import config from "./sepolia.json";

export const NATIVE_ETH = "0x0000000000000000000000000000000000000000" as Address;
export const WETH_SEPOLIA = getAddress("0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14");
export const MULTICALL3 = getAddress("0xcA11bde05977b3631167028862bE2a173976CA11");
const V3_ADDRESS_THIS = "0x0000000000000000000000000000000000000002" as Address; // SwapRouter02: keep output in router
export const UINT256_MAX = 2n ** 256n - 1n;
export const MAX_SLIPPAGE_BPS = 100; // 1%

export type Protocol = "UNISWAP_V3" | "UNISWAP_V2" | "WETH9_WRAP";

export interface Token {
  symbol: string;
  name: string;
  address: Address;
  decimals: number;
  rate_usd: number;
}

export interface Venue {
  id: string;
  name: string;
  protocol: Protocol;
  router: Address;
  quoter?: Address;
  weth: Address;
  fee_tiers?: number[];
  hop_fee_tiers?: number[];
}

export const TOKENS: Token[] = config.tokens.map((t) => ({ ...t, address: getAddress(t.address) }));
export const VENUES: Venue[] = config.dex_venues.map((v) => ({
  ...(v as Omit<Venue, "router" | "weth" | "quoter">),
  router: getAddress(v.router),
  weth: getAddress(v.weth),
  quoter: v.quoter ? getAddress(v.quoter) : undefined,
}));

const ALLOWED_ROUTERS: ReadonlySet<string> = new Set([
  ...VENUES.map((v) => v.router.toLowerCase()),
  WETH_SEPOLIA.toLowerCase(),
]);

const TOKEN_BY_KEY = new Map<string, Token>();
const SYMBOL_BY_ADDR = new Map<string, string>();
const TOKEN_ALIASES: Record<string, string[]> = {
  ETH: ["ether", "ethereum"],
  WETH: ["wrapped ether", "wrapped eth"],
  USDC: ["usd coin", "usdc"],
  DAI: ["dai stablecoin"],
  USDT: ["tether", "tether usd"],
  LINK: ["chainlink", "chainlink token"],
  UNI: ["uniswap"],
  AAVE: ["aave token"],
  WBTC: ["wrapped btc", "wrapped bitcoin"],
  PYUSD: ["paypal usd"],
  GHO: ["gho token"],
  USDE: ["usde"],
};
for (const t of TOKENS) {
  TOKEN_BY_KEY.set(t.symbol.toLowerCase(), t);
  TOKEN_BY_KEY.set(t.address.toLowerCase(), t);
  TOKEN_BY_KEY.set(t.name.toLowerCase(), t);
  for (const alias of TOKEN_ALIASES[t.symbol.toUpperCase()] ?? []) {
    if (!TOKEN_BY_KEY.has(alias)) TOKEN_BY_KEY.set(alias, t);
  }
  SYMBOL_BY_ADDR.set(t.address.toLowerCase(), t.symbol);
}
for (const v of VENUES) {
  const addr = v.weth.toLowerCase();
  if (!SYMBOL_BY_ADDR.has(addr)) SYMBOL_BY_ADDR.set(addr, "WETH");
}

/** Contracts a swap transaction may target. */
export function allowedRouters(): ReadonlySet<string> {
  return ALLOWED_ROUTERS;
}

export function getToken(symbolOrAddress: string): Token | undefined {
  return TOKEN_BY_KEY.get(symbolOrAddress.trim().toLowerCase());
}

const isNative = (a: string) => a.toLowerCase() === NATIVE_ETH;

// ---------------------------------------------------------------------------
// ABIs
// ---------------------------------------------------------------------------

const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256 gasEstimate)",
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[], uint32[], uint256 gasEstimate)",
]);
export const v2RouterAbi = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
]);
export const v3RouterAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)",
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum)) payable returns (uint256)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])",
]);
const wethAbi = parseAbi(["function deposit() payable", "function withdraw(uint256)"]);
export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);
const multicallAbi = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])",
  "function getEthBalance(address addr) view returns (uint256 balance)",
]);

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Human amount -> base units, exact decimal math; extra precision is floored. */
export function toRawAmount(amount: string, decimals: number): bigint {
  const s = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(s) && !/^\.\d+$/.test(s)) throw new Error(`Invalid amount '${amount}'.`);
  const [whole = "0", frac = ""] = s.split(".");
  return parseUnits(`${whole || "0"}.${frac.slice(0, decimals) || "0"}`, decimals);
}

export function applySlippage(rawOut: bigint, slippageBps: number): bigint {
  return (rawOut * BigInt(10_000 - slippageBps)) / 10_000n;
}

export function encodeV3Path(tokens: Address[], fees: number[]): Hex {
  if (tokens.length !== fees.length + 1) throw new Error("V3 path must have exactly one fee per hop.");
  const types: ("address" | "uint24")[] = [];
  const values: (Address | number)[] = [];
  tokens.forEach((t, i) => {
    types.push("address");
    values.push(getAddress(t));
    if (i < fees.length) {
      types.push("uint24");
      values.push(fees[i]!);
    }
  });
  return encodePacked(types, values);
}

export function buildApproveCalldata(spender: Address, amountRaw: bigint): Hex {
  if (amountRaw <= 0n || amountRaw >= UINT256_MAX) {
    throw new Error("Approval must be a bounded, positive amount (uint256.max is forbidden).");
  }
  return encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [getAddress(spender), amountRaw] });
}

export interface UnsignedCall {
  to: Address;
  data: Hex;
  value: bigint;
}

/** Calldata for the selected route. `path` uses wrapped addresses. */
export function buildSwapCalldata(p: {
  protocol: Protocol;
  router: Address;
  path: Address[];
  fees: number[];
  amountInRaw: bigint;
  minOutRaw: bigint;
  recipient: Address;
  deadline: bigint;
  inNative: boolean;
  outNative: boolean;
}): UnsignedCall {
  const recipient = getAddress(p.recipient);
  const path = p.path.map((a) => getAddress(a));
  const value = p.inNative ? p.amountInRaw : 0n;
  const to = getAddress(p.router);

  if (p.protocol === "WETH9_WRAP") {
    const data = p.inNative
      ? encodeFunctionData({ abi: wethAbi, functionName: "deposit" })
      : encodeFunctionData({ abi: wethAbi, functionName: "withdraw", args: [p.amountInRaw] });
    return { to, data, value };
  }

  if (p.protocol === "UNISWAP_V3") {
    const swapRecipient = p.outNative ? V3_ADDRESS_THIS : recipient;
    const calls: Hex[] = [
      path.length === 2
        ? encodeFunctionData({
            abi: v3RouterAbi,
            functionName: "exactInputSingle",
            args: [
              {
                tokenIn: path[0]!,
                tokenOut: path[1]!,
                fee: p.fees[0]!,
                recipient: swapRecipient,
                amountIn: p.amountInRaw,
                amountOutMinimum: p.minOutRaw,
                sqrtPriceLimitX96: 0n,
              },
            ],
          })
        : encodeFunctionData({
            abi: v3RouterAbi,
            functionName: "exactInput",
            args: [{ path: encodeV3Path(path, p.fees), recipient: swapRecipient, amountIn: p.amountInRaw, amountOutMinimum: p.minOutRaw }],
          }),
    ];
    if (p.outNative) {
      calls.push(encodeFunctionData({ abi: v3RouterAbi, functionName: "unwrapWETH9", args: [p.minOutRaw, recipient] }));
    }
    return { to, data: encodeFunctionData({ abi: v3RouterAbi, functionName: "multicall", args: [p.deadline, calls] }), value };
  }

  // Uniswap V2 style
  const data = p.inNative
    ? encodeFunctionData({ abi: v2RouterAbi, functionName: "swapExactETHForTokens", args: [p.minOutRaw, path, recipient, p.deadline] })
    : encodeFunctionData({
        abi: v2RouterAbi,
        functionName: p.outNative ? "swapExactTokensForETH" : "swapExactTokensForTokens",
        args: [p.amountInRaw, p.minOutRaw, path, recipient, p.deadline],
      });
  return { to, data, value };
}

// ---------------------------------------------------------------------------
// Quoting
// ---------------------------------------------------------------------------

interface Spec {
  venue: Venue;
  path: Address[];
  fees: number[];
}

export interface Route {
  name: string;
  venueId: string;
  protocol: Protocol;
  router: Address;
  path: Address[];
  pathSymbols: string[];
  fees: number[];
  amountOutRaw: string;
  amountOut: string;
  feePct: number;
  estimatedGas: number;
  estimatedGasUsd?: number;
  diffVsBestPct: number;
}

export interface AllowanceInfo {
  balanceRaw: string;
  balance: string;
  hasSufficientBalance: boolean;
  allowanceRaw: string;
  needsApproval: boolean;
  spender: Address | null;
}

export interface Quote {
  tokenIn: Token;
  tokenOut: Token;
  amountIn: string;
  amountInRaw: string;
  amountOut: string;
  amountOutRaw: string;
  minimumAmountOut: string;
  minimumAmountOutRaw: string;
  slippageBps: number;
  price: string; // "1 ETH = 2,512.33 USDC"
  priceImpactPct: number | null;
  best: Route;
  routes: Route[]; // best first
  savingsVsWorstPct: number;
  quotedAt: number;
  allowance: AllowanceInfo | null;
}

function symbolFor(addr: string): string {
  return SYMBOL_BY_ADDR.get(addr.toLowerCase()) ?? `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function candidateSpecs(aIn: Address, aOut: Address, inNative: boolean, outNative: boolean, venues: readonly Venue[] = VENUES): Spec[] {
  const specs: Spec[] = [];
  for (const v of venues) {
    const tin = inNative ? v.weth : aIn;
    const tout = outNative ? v.weth : aOut;
    if (tin.toLowerCase() === tout.toLowerCase()) continue;
    const wethish = new Set([v.weth.toLowerCase(), WETH_SEPOLIA.toLowerCase()]);
    const canHop = !wethish.has(tin.toLowerCase()) && !wethish.has(tout.toLowerCase());
    if (v.protocol === "UNISWAP_V3") {
      for (const fee of v.fee_tiers ?? [100, 500, 3000, 10000]) specs.push({ venue: v, path: [tin, tout], fees: [fee] });
      if (canHop) {
        const hop = v.hop_fee_tiers ?? [500, 3000, 10000];
        for (const f1 of hop) for (const f2 of hop) specs.push({ venue: v, path: [tin, v.weth, tout], fees: [f1, f2] });
      }
    } else if (v.protocol === "UNISWAP_V2") {
      specs.push({ venue: v, path: [tin, tout], fees: [] });
      if (canHop) specs.push({ venue: v, path: [tin, v.weth, tout], fees: [] });
    }
  }
  return specs;
}

function quoteCall(spec: Spec, amountIn: bigint): { target: Address; callData: Hex } {
  if (spec.venue.protocol === "UNISWAP_V3") {
    const callData =
      spec.path.length === 2
        ? encodeFunctionData({
            abi: quoterAbi,
            functionName: "quoteExactInputSingle",
            args: [{ tokenIn: spec.path[0]!, tokenOut: spec.path[1]!, amountIn, fee: spec.fees[0]!, sqrtPriceLimitX96: 0n }],
          })
        : encodeFunctionData({ abi: quoterAbi, functionName: "quoteExactInput", args: [encodeV3Path(spec.path, spec.fees), amountIn] });
    return { target: spec.venue.quoter!, callData };
  }
  return { target: spec.venue.router, callData: encodeFunctionData({ abi: v2RouterAbi, functionName: "getAmountsOut", args: [amountIn, spec.path] }) };
}

function decodeQuote(spec: Spec, data: Hex): { out: bigint; gas: bigint | null } {
  if (spec.venue.protocol === "UNISWAP_V3") {
    const fn = spec.path.length === 2 ? "quoteExactInputSingle" : "quoteExactInput";
    const [out, , , gas] = decodeFunctionResult({ abi: quoterAbi, functionName: fn, data }) as readonly [bigint, unknown, unknown, bigint];
    return { out, gas };
  }
  const amounts = decodeFunctionResult({ abi: v2RouterAbi, functionName: "getAmountsOut", data });
  return { out: amounts[amounts.length - 1] ?? 0n, gas: null };
}

/** Quotes each (route, amount) pair in one Multicall3 call; results in the same order. */
async function runQuotes(client: PublicClient, items: { spec: Spec; amount: bigint }[]): Promise<({ out: bigint; gas: bigint | null } | null)[]> {
  const specs = items.map((x) => x.spec);
  const calls = items.map((x) => quoteCall(x.spec, x.amount));
  const results: ({ out: bigint; gas: bigint | null } | null)[] = items.map(() => null);
  try {
    const { data } = await client.call({
      to: MULTICALL3,
      data: encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [calls.map((c) => ({ ...c, allowFailure: true }))] }),
    });
    const decoded = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: data! });
    decoded.forEach((r, i) => {
      if (r.success && r.returnData !== "0x") {
        try {
          results[i] = decodeQuote(specs[i]!, r.returnData);
        } catch {
          results[i] = null;
        }
      }
    });
    return results;
  } catch (e) {
    // a quote that couldn't be verified is not "no liquidity": say so (src/verify)
    if (isUnverified(e)) throw new Error(UNVERIFIED_MESSAGE);
    // otherwise fall through to one call per route
  }
  let unverified = false;
  await Promise.all(
    calls.map(async (c, i) => {
      try {
        const { data } = await client.call({ to: c.target, data: c.callData });
        results[i] = decodeQuote(specs[i]!, data!);
      } catch (e) {
        unverified ||= isUnverified(e);
        results[i] = null;
      }
    }),
  );
  if (unverified && results.every((r) => r === null)) throw new Error(UNVERIFIED_MESSAGE);
  return results;
}

function routeFrom(spec: Spec, out: bigint, gas: bigint | null, tokenOut: Token): Route {
  const syms = spec.path.map(symbolFor);
  const via = syms.length > 2 ? ` via ${syms[1]}` : "";
  let name: string;
  let feePct: number;
  let estimatedGas: number;
  if (spec.venue.protocol === "UNISWAP_V3") {
    name = `${spec.venue.name} (${spec.fees.map((f) => `${f / 10000}%`).join(" → ")}${via})`;
    feePct = spec.fees.reduce((a, f) => a + f / 10000, 0);
    estimatedGas = Number(gas ?? 120_000n) + 60_000;
  } else {
    name = spec.venue.name + (via ? ` (${via.trim()})` : "");
    feePct = 0.3 * (spec.path.length - 1);
    estimatedGas = 110_000 + 50_000 * (spec.path.length - 1);
  }
  return {
    name,
    venueId: spec.venue.id,
    protocol: spec.venue.protocol,
    router: spec.venue.router,
    path: spec.path,
    pathSymbols: syms,
    fees: spec.fees,
    amountOutRaw: out.toString(),
    amountOut: formatUnits(out, tokenOut.decimals),
    feePct: Math.round(feePct * 10000) / 10000,
    estimatedGas,
    diffVsBestPct: 0,
  };
}

const pct = (num: bigint, den: bigint) => (den > 0n ? Number((num * 1_000_000n) / den) / 10_000 : 0);

interface Funds {
  balance: bigint;
  /** Allowance per spender (lower-case address). */
  allowances: Map<string, bigint>;
}

/** The owner's balance of `token` and its allowance to each spender, in one Multicall3 call. */
async function readFunds(client: PublicClient, token: Token, owner: Address, spenders: Address[]): Promise<Funds> {
  const native = isNative(token.address);
  const unique = [...new Set(spenders.map((s) => s.toLowerCase()))].filter((s) => s !== token.address.toLowerCase());
  const calls = [
    native
      ? { target: MULTICALL3, callData: encodeFunctionData({ abi: multicallAbi, functionName: "getEthBalance", args: [owner] }) }
      : { target: token.address, callData: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [owner] }) },
    ...(native ? [] : unique.map((spender) => ({ target: token.address, callData: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [owner, getAddress(spender)] }) }))),
  ];
  const { data } = await client.call({
    to: MULTICALL3,
    data: encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [calls.map((c) => ({ ...c, allowFailure: false }))] }),
  });
  const [first, ...rest] = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: data! });
  const word = (r: { returnData: Hex } | undefined) => (r && r.returnData.length >= 66 ? BigInt(r.returnData.slice(0, 66)) : 0n);
  return { balance: word(first), allowances: new Map(unique.map((spender, i) => [spender, word(rest[i])])) };
}

/** Balance and allowance(owner, spender) for the input token, from what readFunds read. */
function allowanceFrom(funds: Funds, token: Token, spender: Address | null, amountInRaw: bigint): AllowanceInfo {
  // Unwrapping WETH via WETH9.withdraw needs no approval
  const noApproval = isNative(token.address) || !spender || spender.toLowerCase() === token.address.toLowerCase();
  const allowance = noApproval ? 0n : (funds.allowances.get(spender.toLowerCase()) ?? 0n);
  return {
    balanceRaw: funds.balance.toString(),
    balance: formatUnits(funds.balance, token.decimals),
    hasSufficientBalance: funds.balance >= amountInRaw,
    allowanceRaw: allowance.toString(),
    needsApproval: !noApproval && allowance < amountInRaw,
    spender: noApproval ? null : spender,
  };
}

/** Quotes every venue/route, picks the best output and reads the user's balance/allowance for it. */
export async function getQuote(
  client: PublicClient,
  p: { tokenIn: string; tokenOut: string; amountIn: string; slippageBps: number; user?: Address; venues?: readonly string[] },
  opts?: { ratesUsd?: Partial<Record<string, number>>; directOnly?: boolean },
): Promise<Quote> {
  const baseIn = getToken(p.tokenIn);
  const baseOut = getToken(p.tokenOut);
  if (!baseIn || !baseOut) throw new Error(`Unknown token: '${p.tokenIn}' or '${p.tokenOut}' is not on the verified list.`);
  const liveRate = (t: Token): number => {
    const r = opts?.ratesUsd?.[t.symbol.toUpperCase()];
    return typeof r === "number" && Number.isFinite(r) && r > 0 ? r : t.rate_usd;
  };
  const tokenIn: Token = { ...baseIn, rate_usd: liveRate(baseIn) };
  const tokenOut: Token = { ...baseOut, rate_usd: liveRate(baseOut) };
  if (tokenIn.address === tokenOut.address) throw new Error("Input and output token must be different.");
  if (!Number.isInteger(p.slippageBps) || p.slippageBps < 1 || p.slippageBps > MAX_SLIPPAGE_BPS) {
    throw new Error(`Slippage must be 1-${MAX_SLIPPAGE_BPS} bps (max ${MAX_SLIPPAGE_BPS / 100}%).`);
  }
  const rawIn = toRawAmount(p.amountIn, tokenIn.decimals);
  if (rawIn <= 0n) throw new Error(`Swap amount must be greater than 0 ${tokenIn.symbol}.`);

  const inNative = isNative(tokenIn.address);
  const outNative = isNative(tokenOut.address);
  const aIn = inNative ? WETH_SEPOLIA : tokenIn.address;
  const aOut = outNative ? WETH_SEPOLIA : tokenOut.address;

  let routes: Route[];
  let bestSpec: Spec | null = null;
  let funds: Funds | null = null;
  /** Price impact reference: 1/1000th of the size. */
  const refIn = rawIn / 1000n > 0n ? rawIn / 1000n : 1n;
  let refs = new Map<Spec, { out: bigint; gas: bigint | null } | null>();
  if (aIn === aOut) {
    routes = [
      {
        name: `WETH9 ${inNative ? "Wrap" : "Unwrap"}`,
        venueId: "weth9",
        protocol: "WETH9_WRAP",
        router: WETH_SEPOLIA,
        path: [WETH_SEPOLIA],
        pathSymbols: [tokenIn.symbol, tokenOut.symbol],
        fees: [],
        amountOutRaw: rawIn.toString(),
        amountOut: formatUnits(rawIn, tokenOut.decimals),
        feePct: 0,
        estimatedGas: 50_000,
        diffVsBestPct: 0,
      },
    ];
    if (p.user) {
      funds = await readFunds(client, tokenIn, getAddress(p.user), []);
    } else {
      await client.getBlockNumber(); // fail now if the RPC is down
    }
  } else {
    const activeVenues = p.venues ? VENUES.filter((v) => p.venues!.includes(v.id)) : VENUES;
    if (!activeVenues.length) {
      throw new Error("No swap apps are connected. Connect Uniswap, SushiSwap, or PancakeSwap in Connected apps.");
    }
    const candidates = candidateSpecs(aIn, aOut, inNative, outNative, activeVenues);
    const specs = opts?.directOnly ? candidates.filter((spec) => spec.path.length === 2) : candidates;
    const needRef = refIn !== rawIn;
    const quoteItems = needRef
      ? [...specs.map((spec) => ({ spec, amount: rawIn })), ...specs.map((spec) => ({ spec, amount: refIn }))]
      : specs.map((spec) => ({ spec, amount: rawIn }));
    // The price-impact reference (1/1000th of the size) for every route in the same call as the quotes,
    // and the user's balance and allowances alongside: one round trip instead of three.
    const [both, read, gasPriceWei] = await Promise.all([
      runQuotes(client, quoteItems),
      p.user ? readFunds(client, tokenIn, getAddress(p.user), inNative ? [] : activeVenues.map((v) => v.router)) : Promise.resolve(null),
      typeof client.getGasPrice === "function" ? client.getGasPrice().catch(() => 1_000_000_000n) : Promise.resolve(1_000_000_000n),
    ]);
    funds = read;
    const ethRateUsd = opts?.ratesUsd?.ETH ?? TOKEN_BY_KEY.get("eth")?.rate_usd ?? 3000;
    const results = both.slice(0, specs.length);
    refs = new Map(specs.map((spec, i) => [spec, (needRef ? both[specs.length + i] : both[i]) ?? null]));
    const found = specs
      .map((s, i) => ({ s, r: results[i] }))
      .filter((x): x is { s: Spec; r: { out: bigint; gas: bigint | null } } => !!x.r && x.r.out > 0n)
      .map((x) => {
        const route = routeFrom(x.s, x.r.out, x.r.gas, tokenOut);
        const gasUsd = (route.estimatedGas * Number(gasPriceWei) / 1e18) * ethRateUsd;
        route.estimatedGasUsd = Math.round(gasUsd * 10000) / 10000;
        const grossUsd = Number(formatUnits(x.r.out, tokenOut.decimals)) * tokenOut.rate_usd;
        return { spec: x.s, route, netUsd: grossUsd - gasUsd };
      });
    if (!found.length) {
      throw new Error(`No liquidity route for ${tokenIn.symbol} → ${tokenOut.symbol} across ${VENUES.length} DEX venues.`);
    }
    found.sort((a, b) => {
      const netDiff = b.netUsd - a.netUsd;
      if (Math.abs(netDiff) > 1e-9) return netDiff;
      const d = BigInt(b.route.amountOutRaw) - BigInt(a.route.amountOutRaw);
      return d !== 0n ? (d > 0n ? 1 : -1) : a.route.estimatedGas - b.route.estimatedGas;
    });
    routes = found.map((f) => f.route);
    bestSpec = found[0]!.spec;
  }

  const best = routes[0]!;
  const bestOut = BigInt(best.amountOutRaw);
  for (const r of routes) r.diffVsBestPct = pct(BigInt(r.amountOutRaw) - bestOut, bestOut);
  const worstOut = BigInt(routes[routes.length - 1]!.amountOutRaw);
  const savingsVsWorstPct = routes.length > 1 ? pct(bestOut - worstOut, worstOut) : 0;

  const minOut = applySlippage(bestOut, p.slippageBps);

  // Price impact: the winner's price vs. a quote for 1/1000th of the size
  let priceImpactPct: number | null = best.protocol === "WETH9_WRAP" ? 0 : null;
  if (bestSpec) {
    const ref = refs.get(bestSpec);
    if (ref && ref.out > 0n) {
      // impact = 1 - (out/in) / (refOut/refIn)
      const impact = 1 - Number((bestOut * refIn * 1_000_000n) / (rawIn * ref.out)) / 1_000_000;
      priceImpactPct = Math.max(0, Math.round(impact * 100_000) / 1000);
    }
  }

  const amountOutNum = Number(formatUnits(bestOut, tokenOut.decimals));
  const amountInNum = Number(formatUnits(rawIn, tokenIn.decimals));
  const rate = amountInNum > 0 ? amountOutNum / amountInNum : 0;
  const fmt = (x: number) => (x >= 1 ? x.toLocaleString("en-US", { maximumFractionDigits: 4 }) : x.toPrecision(6));

  const allowance = p.user
    ? allowanceFrom(funds ?? (await readFunds(client, tokenIn, getAddress(p.user), [])), tokenIn, inNative ? null : best.router, rawIn)
    : null;

  return {
    tokenIn,
    tokenOut,
    amountIn: formatUnits(rawIn, tokenIn.decimals),
    amountInRaw: rawIn.toString(),
    amountOut: best.amountOut,
    amountOutRaw: best.amountOutRaw,
    minimumAmountOut: formatUnits(minOut, tokenOut.decimals),
    minimumAmountOutRaw: minOut.toString(),
    slippageBps: p.slippageBps,
    price: `1 ${tokenIn.symbol} = ${fmt(rate)} ${tokenOut.symbol}`,
    priceImpactPct,
    best,
    routes,
    savingsVsWorstPct,
    quotedAt: Math.floor(Date.now() / 1000),
    allowance,
  };
}

/** Builds the unsigned swap call for exactly the route the quote selected. */
export function buildSwapCall(q: Quote, recipient: Address, deadlineSeconds: number): UnsignedCall {
  const minOut = BigInt(q.minimumAmountOutRaw);
  if (minOut <= 0n) throw new Error("Minimum output rounds to zero; increase the swap amount.");
  return buildSwapCalldata({
    protocol: q.best.protocol,
    router: q.best.router,
    path: q.best.path,
    fees: q.best.fees,
    amountInRaw: BigInt(q.amountInRaw),
    minOutRaw: minOut,
    recipient,
    deadline: BigInt(Math.floor(Date.now() / 1000) + deadlineSeconds),
    inNative: isNative(q.tokenIn.address),
    outNative: isNative(q.tokenOut.address),
  });
}

/** For tests: decode a V3 path back into tokens and fees. */
export function decodeV3Path(path: Hex): { tokens: Address[]; fees: number[] } {
  const hex = path.slice(2);
  const tokens: Address[] = [];
  const fees: number[] = [];
  let i = 0;
  while (true) {
    tokens.push(getAddress(`0x${hex.slice(i, i + 40)}`));
    i += 40;
    if (i >= hex.length) break;
    fees.push(parseInt(hex.slice(i, i + 6), 16));
    i += 6;
  }
  return { tokens, fees };
}
