/**
 * ETH and token balances.
 *
 * - balance(): one balance right now (ETH, or one ERC-20).
 * - balanceUpdate(): runs once per new block range. Transfer logs say WHICH tokens changed and give
 *   an "expected" balance (old + received − sent), then balanceOf() on the chain gives the REAL
 *   balance at that exact block. The real number is always what's saved and shown. If it differs
 *   from the expected one (fee-on-transfer, rebasing or misbehaving tokens), the token is marked
 *   "irregular". ETH is re-read every time, since ETH movements create no Transfer logs.
 * - reconcileAll(): safety net that re-reads every tracked token, for changes that emit no logs
 *   (e.g. rebasing tokens) and on first load ("instant balances" from the curated list).
 *
 * Token balances and metadata are read with Multicall3 (many calls in one eth_call).
 * Token names/symbols are untrusted and always pass through sanitizeTokenMeta().
 */
import { findKnownToken, getTokenList, type ChainConfig } from "./config";
import type { ChainCache, StoredBalance, TrackedToken } from "./cache";
import {
  decodeAggregate3,
  decodeString,
  decodeUint,
  encodeAggregate3,
  encodeCall,
  fromQuantity,
  normalizeAddress,
  padAddress,
  SELECTORS,
  toQuantity,
  type Call3,
} from "./encoding";
import type { RpcClient } from "./rpc";
import { sanitizeTokenMeta } from "./safety";
import type { BalanceResult, TransferLog } from "./types";

export interface BalanceDeps {
  rpc: RpcClient;
  chain: ChainConfig;
}

/** Calls per Multicall request. TODO(rpc-owner): rough; some RPCs cap eth_call gas or response size. */
const MULTICALL_BATCH = 150;

/** "latest" or a block number as an RPC block tag. Pin a number whenever results must line up. */
function blockTag(block: bigint | "latest"): string {
  return block === "latest" ? "latest" : toQuantity(block);
}

/** Formats a raw integer amount with its decimals, e.g. (1500000n, 6) -> "1.5". */
export function formatUnits(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const frac = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Native ETH balance in wei. */
export async function getEthBalance(rpc: RpcClient, account: string, block: bigint | "latest" = "latest"): Promise<bigint> {
  return fromQuantity(await rpc.request<string>("eth_getBalance", [normalizeAddress(account), blockTag(block)]));
}

/** Runs Call3 batches through Multicall3 at one block; results come back in the same order. */
async function multicall(deps: BalanceDeps, calls: Call3[], block: bigint | "latest") {
  const out = [];
  for (let i = 0; i < calls.length; i += MULTICALL_BATCH) {
    const batch = calls.slice(i, i + MULTICALL_BATCH);
    const data = await deps.rpc.request<string>("eth_call", [
      { to: deps.chain.multicall3, data: encodeAggregate3(batch) },
      blockTag(block),
    ]);
    out.push(...decodeAggregate3(data, batch.length));
  }
  return out;
}

/** balanceOf(account) for many tokens at one block. A token whose call fails maps to null. */
export async function getTokenBalances(
  deps: BalanceDeps,
  account: string,
  tokens: string[],
  block: bigint | "latest" = "latest",
): Promise<Map<string, bigint | null>> {
  const acct = normalizeAddress(account);
  const list = [...new Set(tokens.map((t) => normalizeAddress(t)))];
  const results = await multicall(
    deps,
    list.map((t) => ({ target: t, callData: encodeCall(SELECTORS.balanceOf, [padAddress(acct)]) })),
    block,
  );
  const map = new Map<string, bigint | null>();
  list.forEach((t, i) => {
    const r = results[i];
    try {
      map.set(t, r?.success ? decodeUint(r.returnData) : null);
    } catch {
      map.set(t, null); // not a real ERC-20 (or a broken one)
    }
  });
  return map;
}

/** name/symbol/decimals for tokens, sanitized. Curated tokens use our list; others are read on-chain. */
export async function getTokenMeta(deps: BalanceDeps, tokens: string[]): Promise<Map<string, TrackedToken>> {
  const out = new Map<string, TrackedToken>();
  const unknown: string[] = [];
  for (const t of tokens.map((x) => normalizeAddress(x))) {
    const known = findKnownToken(deps.chain.chainId, t);
    if (known) out.set(t, { ...known, suspicious: false, irregular: false });
    else unknown.push(t);
  }
  if (unknown.length === 0) return out;

  const calls = unknown.flatMap((t) => [
    { target: t, callData: SELECTORS.name },
    { target: t, callData: SELECTORS.symbol },
    { target: t, callData: SELECTORS.decimals },
  ]);
  const res = await multicall(deps, calls, "latest");
  unknown.forEach((t, i) => {
    const read = (j: number, decode: (d: string) => string | number) => {
      const r = res[i * 3 + j];
      try {
        return r?.success ? decode(r.returnData) : undefined;
      } catch {
        return undefined;
      }
    };
    const rawDecimals = read(2, (d) => Number(decodeUint(d)));
    const decimals = typeof rawDecimals === "number" && rawDecimals <= 77 ? rawDecimals : 18; // TODO(security): flag odd decimals
    const meta = sanitizeTokenMeta(read(0, decodeString) as string | undefined, read(1, decodeString) as string | undefined);
    out.set(t, { address: t, name: meta.name, symbol: meta.symbol, decimals, suspicious: meta.suspicious, irregular: false });
  });
  return out;
}

/** Builds the public BalanceResult shape. */
function toResult(chainId: string, account: string, b: StoredBalance): BalanceResult {
  return {
    chainId,
    account,
    token: b.token,
    symbol: b.symbol,
    decimals: b.decimals,
    rawAmount: b.rawAmount,
    formatted: formatUnits(BigInt(b.rawAmount), b.decimals),
    blockNumber: b.blockNumber,
    irregular: b.irregular,
  };
}

/**
 * Public endpoint: one balance. Omit tokenAddress for ETH.
 * `block` defaults to the latest block; the result says which block it was read at.
 */
export async function balance(
  deps: BalanceDeps,
  account: string,
  tokenAddress?: string,
  block?: bigint,
): Promise<BalanceResult> {
  const acct = normalizeAddress(account);
  const at = block ?? fromQuantity(await deps.rpc.request<string>("eth_blockNumber"));
  if (!tokenAddress) {
    const wei = await getEthBalance(deps.rpc, acct, at);
    return toResult(deps.chain.chainId, acct, { token: "ETH", symbol: "ETH", decimals: 18, rawAmount: wei.toString(), blockNumber: at.toString(), irregular: false });
  }
  const token = normalizeAddress(tokenAddress);
  const [balances, meta] = await Promise.all([getTokenBalances(deps, acct, [token], at), getTokenMeta(deps, [token])]);
  const raw = balances.get(token);
  if (raw === null || raw === undefined) throw new Error("This address is not a readable ERC-20 token.");
  const m = meta.get(token)!;
  return toResult(deps.chain.chainId, acct, { token, symbol: m.symbol, decimals: m.decimals, rawAmount: raw.toString(), blockNumber: at.toString(), irregular: false });
}

/** Adds metadata for tokens seen for the first time; returns the full tracked map. */
async function trackNewTokens(deps: BalanceDeps & { cache: ChainCache }, account: string, tokens: string[]) {
  const tracked = await deps.cache.getTrackedTokens(deps.chain.chainId, account);
  const fresh = tokens.filter((t) => !tracked[t]);
  if (fresh.length) {
    for (const [addr, meta] of await getTokenMeta(deps, fresh)) tracked[addr] = meta;
    await deps.cache.saveTrackedTokens(deps.chain.chainId, account, tracked);
  }
  return tracked;
}

/**
 * Per-block update. `range` is the block range just processed and `transfers` the Transfer logs
 * found in it. Returns the balances that changed and the tokens newly marked irregular.
 */
export async function balanceUpdate(
  deps: BalanceDeps & { cache: ChainCache },
  account: string,
  range: { from: bigint; to: bigint },
  transfers: TransferLog[],
): Promise<{ changed: BalanceResult[]; irregular: string[] }> {
  const acct = normalizeAddress(account);
  const chainId = deps.chain.chainId;
  const stored = await deps.cache.getBalances(chainId, acct);
  const erc20 = transfers.filter((t) => t.type === "erc20");

  // 1. Which tokens changed (+ any marked irregular earlier, which are checked every block)
  let tracked = await deps.cache.getTrackedTokens(chainId, acct);
  const affected = new Set(erc20.map((t) => t.token));
  for (const t of Object.values(tracked)) if (t.irregular) affected.add(t.address);
  tracked = await trackNewTokens(deps, acct, [...affected]);

  // 2. Expected balances from the logs. Valid because sync.ts processes block ranges back-to-back:
  //    every transfer between the stored balance's block and range.from - 1 was already applied.
  const expected = new Map<string, bigint>();
  for (const token of affected) {
    const prev = stored[token];
    if (!prev || BigInt(prev.blockNumber) >= range.from) continue;
    let v = BigInt(prev.rawAmount);
    for (const t of erc20.filter((x) => x.token === token)) {
      if (t.direction === "in") v += BigInt(t.rawAmount);
      if (t.direction === "out") v -= BigInt(t.rawAmount);
    }
    expected.set(token, v);
  }

  // 3. Verify against the chain at the SAME block (pinned, so a new block can't sneak in between)
  const actual = await getTokenBalances(deps, acct, [...affected], range.to);
  const eth = await getEthBalance(deps.rpc, acct, range.to);

  // 4. Save the real numbers, flag mismatches
  const changed: BalanceResult[] = [];
  const irregular: string[] = [];
  const blockNumber = range.to.toString();
  for (const [token, raw] of actual) {
    if (raw === null) continue; // unreadable token: keep the old value, TODO(security): flag it
    const meta = tracked[token];
    const mismatch = expected.has(token) && expected.get(token) !== raw;
    if (mismatch && meta && !meta.irregular) {
      meta.irregular = true;
      irregular.push(token);
    }
    const next: StoredBalance = {
      token,
      symbol: meta?.symbol ?? "???",
      decimals: meta?.decimals ?? 18,
      rawAmount: raw.toString(),
      blockNumber,
      irregular: meta?.irregular ?? false,
    };
    if (stored[token]?.rawAmount !== next.rawAmount) changed.push(toResult(chainId, acct, next));
    stored[token] = next;
  }
  const ethNext: StoredBalance = { token: "ETH", symbol: "ETH", decimals: 18, rawAmount: eth.toString(), blockNumber, irregular: false };
  if (stored.ETH?.rawAmount !== ethNext.rawAmount) changed.push(toResult(chainId, acct, ethNext));
  stored.ETH = ethNext;

  await deps.cache.saveBalances(chainId, acct, stored);
  if (irregular.length) await deps.cache.saveTrackedTokens(chainId, acct, tracked);
  return { changed, irregular };
}

/**
 * Re-reads ETH and EVERY tracked token (plus the curated list) at one block and saves the result.
 * Use on first load and every N blocks as a safety net. Returns what changed.
 */
export async function reconcileAll(
  deps: BalanceDeps & { cache: ChainCache },
  account: string,
  block: bigint,
): Promise<{ changed: BalanceResult[] }> {
  const acct = normalizeAddress(account);
  const curated = getTokenList(deps.chain.chainId).map((t) => t.address);
  const tracked = await trackNewTokens(deps, acct, curated);
  const stored = await deps.cache.getBalances(deps.chain.chainId, acct);
  const actual = await getTokenBalances(deps, acct, Object.keys(tracked), block);
  const eth = await getEthBalance(deps.rpc, acct, block);
  const changed: BalanceResult[] = [];
  const blockNumber = block.toString();

  for (const [token, raw] of actual) {
    if (raw === null) continue;
    const meta = tracked[token];
    const next: StoredBalance = {
      token,
      symbol: meta?.symbol ?? "???",
      decimals: meta?.decimals ?? 18,
      rawAmount: raw.toString(),
      blockNumber,
      irregular: meta?.irregular ?? false,
    };
    if (stored[token]?.rawAmount !== next.rawAmount) changed.push(toResult(deps.chain.chainId, acct, next));
    stored[token] = next;
  }
  const ethNext: StoredBalance = { token: "ETH", symbol: "ETH", decimals: 18, rawAmount: eth.toString(), blockNumber, irregular: false };
  if (stored.ETH?.rawAmount !== ethNext.rawAmount) changed.push(toResult(deps.chain.chainId, acct, ethNext));
  stored.ETH = ethNext;
  await deps.cache.saveBalances(deps.chain.chainId, acct, stored);
  return { changed };
}
