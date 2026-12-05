// @pipeline sign
/**
 * Batch payments, Node side (wallet core gates 4 and 5): build and simulate one transaction that pays
 * several recipients, all or nothing. The account calls itself: `execute(mode, calls)` on MetaMask's
 * EIP-7702 delegator in the ERC-7579 batch mode that reverts everything if one call fails. The
 * account's first batch also sets the delegation (an EIP-7702 transaction with one authorization,
 * which Rust signs). Nothing is signed here.
 *
 * The recipients and rules come from Rust (resolved from the wallet's contacts there, never from the
 * model); Node takes one balance snapshot at a pinned block, works the amounts out
 * (batchAmounts.ts), encodes the calls, simulates them on proven state, and sets gas and fees. Rust
 * decodes the bytes and works every amount out again before signing (signing/batch_decode.rs).
 */
import {
  decodeAbiParameters,
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  formatUnits,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
  type TransactionSerializableEIP7702,
} from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import { z } from "zod";
import { getChain, type ChainConfig } from "../chain/config";
import { fromQuantity, toQuantity } from "../chain/encoding";
import { assertRpcChain } from "../chain/endpoint";
import type { RpcClient } from "../chain/rpc";
import { buildSwapCalldata, decodeV3Path, getToken, NATIVE_ETH, TOKENS, v2RouterAbi, VENUES, v3RouterAbi, WETH_SEPOLIA, type Quote, type UnsignedCall } from "../swap/aggregator";
import { ATOMIC_VENUE_IDS, checkPins, PINS } from "../swap/atomicPins";
import { computeBatchAmounts, type BatchAmountStep } from "./batchAmounts";
import { DELEGATED_CODE, DELEGATOR } from "./delegator";

export { DELEGATED_CODE, DELEGATOR };
import { lookupTransaction, sendOnce, type BroadcastOptions, type BroadcastOutcome } from "./broadcast";
import { APPROVAL_WINDOW_MS, readFees, TransferError } from "./send";

/** ERC-7579 batch mode, default exec type: any failing call reverts the whole batch. */
export const BATCH_MODE: Hex = `0x01${"00".repeat(31)}`;
export const MAX_PAYMENTS = 50;
/** Extra gas for the first batch's authorization (EIP-7702 PER_EMPTY_ACCOUNT_COST). */
const AUTHORIZATION_GAS = 25_000n;
const GAS_BUFFER_PERCENT = 20n;

const batchAbi = parseAbi(["function execute(bytes32 mode, bytes executionCalldata)"]);
const erc20Abi = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const executionsParam = [{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }] as const;
type Execution = { target: Address; value: bigint; callData: Hex };

function encodeExecutions(executions: readonly Execution[]): Hex {
  return encodeFunctionData({ abi: batchAbi, functionName: "execute", args: [BATCH_MODE, encodeAbiParameters(executionsParam, [executions])] });
}

const address = z.string().refine((a) => isAddress(a), "not an address").transform((a) => getAddress(a));
/** What Rust hands over (internal.batch.prepare): resolved recipients and rules, in the user's order. */
/** A compressed secp256k1 public key: 0x02 or 0x03, then 32 bytes. */
const compressedKey = z.custom<Hex>((v) => typeof v === "string" && /^0x0[23][0-9a-fA-F]{64}$/.test(v), "a compressed public key");
export const batchRequestSchema = z.object({
  from: address,
  payments: z
    .array(
      z.object({
        to: address,
        asset: z.union([z.literal("ETH"), address]),
        rule: z.union([z.object({ fixed: z.string().regex(/^[1-9][0-9]{0,77}$/) }).strict(), z.object({ percentBp: z.number().int().min(1).max(10_000) }).strict()]),
      }).strict(),
    )
    .min(1)
    .max(MAX_PAYMENTS),
  /** A stealth batch (Rust: signing/stealth.rs): one ERC-5564 announcement per payment, the i-th for the i-th. */
  announcements: z
    .array(z.object({ stealth: address, ephemeral: compressedKey, viewTag: z.number().int().min(0).max(255) }).strict())
    .optional(),
}).strict().refine((r) => !r.announcements || (r.announcements.length === r.payments.length && r.announcements.every((a, i) => a.stealth.toLowerCase() === r.payments[i]!.to.toLowerCase())), {
  message: "each payment needs exactly its own announcement",
}).refine((r) => !r.announcements || r.payments.every((p) => p.asset === "ETH"), {
  // The recipient can't see or move tokens at a stealth address yet (ETH-only listing and sweep), so they would be stranded.
  message: "a stealth payment can only be ETH for now",
});
export type BatchRequest = z.infer<typeof batchRequestSchema>;

export interface BatchPayment {
  to: Address;
  asset: "ETH" | Address;
  amount: bigint;
  /** How it was worked out: "fixed", or the share and what it was a share of. */
  how: string;
}

export interface PreparedBatch {
  id: Hex;
  from: Address;
  /**
   * "upgrade": the account's first batch, which also delegates it (EIP-7702). "revoke": no
   * payments; undoes the delegation (an authorization to the zero address).
   */
  kind: "plain" | "upgrade" | "revoke";
  unsigned: Hex;
  approvalId: Hex;
  expiresAt: number;
  nonce: number;
  snapshot: { block: bigint; balances: Record<string, bigint> };
  feeReserveWei: bigint;
  payments: BatchPayment[];
  /** Total per asset. */
  totals: Record<string, bigint>;
  /** Every recipient this one transaction publicly links to the account. */
  publicRecipients: Address[];
  tx: TransactionSerializableEIP1559 | TransactionSerializableEIP7702;
  atomicSwap?: AtomicRoute & { amountIn: bigint; deadline: bigint; swap: UnsignedCall };
}

/** The calldata for `payments`, in order. */
/** The ERC-5564 Announcer (Rust pins it with its code hash: signing/batch_decode.rs `ANNOUNCER`). */
export const ANNOUNCER: Address = "0x55649E01B5Df198D18D95b5cc5051630cfD45564";
const announceAbi = parseAbi(["function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)"]);
export type Announcement = { stealth: Address; ephemeral: Hex; viewTag: number };

/** The payments, then (a stealth batch) their announcements: scheme 1, metadata = the view tag only. */
export function encodeBatch(payments: readonly { to: Address; asset: "ETH" | Address; amount: bigint }[], announcements: readonly Announcement[] = []): Hex {
  const executions = payments.map((p) =>
    p.asset === "ETH"
      ? { target: p.to, value: p.amount, callData: "0x" as Hex }
      : { target: p.asset, value: 0n, callData: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [p.to, p.amount] }) },
  );
  for (const a of announcements) {
    executions.push({ target: ANNOUNCER, value: 0n, callData: encodeFunctionData({ abi: announceAbi, functionName: "announce", args: [1n, a.stealth, a.ephemeral, toHex(a.viewTag, { size: 1 })] }) });
  }
  return encodeExecutions(executions);
}

/** The unsigned bytes Rust decodes: type 2, or type 4 with the authorization's signature zeroed. */
export function serializeUnsigned(tx: TransactionSerializableEIP1559 | TransactionSerializableEIP7702): Hex {
  return serializeTransaction(tx);
}

function errorOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
}

/**
 * Gas charged before execution starts: 21,000, the calldata (EIP-2028: 16 per non-zero byte, 4 per
 * zero byte) and 25,000 per EIP-7702 authorization. The limit must also cover EIP-7623's calldata
 * floor (21,000 + 10 per zero byte + 40 per non-zero byte).
 */
export function intrinsicGas(data: Hex, authorizations: number): { upfront: bigint; floor: bigint } {
  let zero = 0n;
  let nonZero = 0n;
  for (let i = 2; i < data.length; i += 2) data.slice(i, i + 2) === "00" ? zero++ : nonZero++;
  return { upfront: 21_000n + 16n * nonZero + 4n * zero + AUTHORIZATION_GAS * BigInt(authorizations), floor: 21_000n + 10n * zero + 40n * nonZero };
}
/** Reading the delegate's code when the call runs (a cold account read, EIP-7702). */
const DELEGATION_READ_GAS = 2_600n;
/** Gas left for the batch's own execution under `gasLimit`, or 0 when the limit can't even start it. */
function executionGas(gasLimit: bigint, data: Hex, authorizations: number): bigint {
  const { upfront, floor } = intrinsicGas(data, authorizations);
  const left = gasLimit - upfront - DELEGATION_READ_GAS;
  return gasLimit < floor || left <= 0n ? 0n : left;
}
const GAS_ATTEMPTS = 4;

/** Gas before the estimate: enough for the amounts' first pass (the reserve is recomputed after). */
function provisionalGas(n: number, upgrade: boolean): bigint {
  return 30_000n + BigInt(n) * 60_000n + (upgrade ? AUTHORIZATION_GAS : 0n);
}

/**
 * Stops before any amounts when the paying (agent) account can't cover the batch: per asset, the
 * fixed amounts plus, for ETH, the fee reserve, and at least 1 base unit per percentage. The message
 * says how much is missing, for a top-up from main (an ordinary send with its own approval).
 */
function shortfall(from: Address, balances: ReadonlyMap<string, bigint>, feeReserveWei: bigint, steps: readonly BatchAmountStep[]): void {
  const need = new Map<string, bigint>([["ETH", feeReserveWei]]);
  for (const s of steps) need.set(s.asset, (need.get(s.asset) ?? 0n) + ("fixed" in s.rule ? s.rule.fixed : 1n));
  const missing = [...need].flatMap(([asset, n]) => {
    const has = balances.get(asset) ?? 0n;
    if (has >= n) return [];
    const short = n - has;
    return [asset === "ETH" ? `${formatUnits(short, 18)} ETH` : `${short} base units of ${asset}`];
  });
  if (missing.length) {
    throw new TransferError("INSUFFICIENT_ETH", `The agent account ${from} needs at least ${missing.join(" and ")} more (fees included). Top it up from your main account, then pay. Nothing was prepared.`);
  }
}

/** `request` is checked here (batchRequestSchema): it comes from Rust over the bridge. */
export async function prepareBatch(deps: { rpc: RpcClient; chain: ChainConfig; now?: () => number }, request: unknown): Promise<PreparedBatch> {
  const { rpc, chain } = deps;
  const req = batchRequestSchema.parse(request);
  const from = req.from;
  await assertRpcChain(rpc, chain);
  const head = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!head?.number) throw new TransferError("RPC_ERROR", "The RPC returned no latest block.");
  const block = fromQuantity(head.number);
  const tag = toQuantity(block);

  const code = (await rpc.request<string>("eth_getCode", [from, tag])).toLowerCase();
  const kind = code === "0x" ? "upgrade" : code === DELEGATED_CODE ? "plain" : null;
  if (!kind) throw new TransferError("INVALID_INPUT", "This account already runs other contract code, so Paws won't batch from it.");

  const assets = [...new Set(req.payments.map((p) => p.asset))];
  const balances = new Map<string, bigint>();
  await Promise.all(
    assets.map(async (asset) => {
      if (asset === "ETH") balances.set("ETH", fromQuantity(await rpc.request<string>("eth_getBalance", [from, tag])));
      else {
        const raw = await rpc.request<Hex>("eth_call", [{ to: asset, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [from] }) }, tag]);
        balances.set(asset.toLowerCase(), decodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", data: raw }));
      }
    }),
  );
  if (!balances.has("ETH")) balances.set("ETH", fromQuantity(await rpc.request<string>("eth_getBalance", [from, tag])));
  const [nonceHex, fees] = await Promise.all([rpc.request<string>("eth_getTransactionCount", [from, "pending"]), readFees(rpc, tag)]);
  const nonce = Number(fromQuantity(nonceHex));

  const steps: BatchAmountStep[] = req.payments.map((p) => ({
    asset: p.asset === "ETH" ? "ETH" : p.asset.toLowerCase(),
    rule: "fixed" in p.rule ? { fixed: BigInt(p.rule.fixed) } : { percentBp: p.rule.percentBp },
  }));
  const amountsFor = (gas: bigint) => {
    shortfall(from, balances, gas * fees.maxFeePerGas, steps);
    const r = computeBatchAmounts(balances, gas * fees.maxFeePerGas, steps);
    if (!r.ok) {
      const e = r.error;
      const what = e.kind === "zero" ? "would send nothing" : e.kind === "insufficient" ? `needs more than is left at that point (${e.left} base units left)` : "has an invalid percentage";
      throw new TransferError("INSUFFICIENT_ETH", `Payment ${e.step + 1} ${what}. Nothing was prepared.`);
    }
    return r.value;
  };
  const withAmounts = (amounts: bigint[]) => req.payments.map((p, i) => ({ to: p.to, asset: p.asset, amount: amounts[i]! }));
  const delegated = kind === "upgrade" ? { [from]: { code: DELEGATED_CODE } } : undefined;

  // 1. First pass at a generous gas, then simulate: one failing payment fails the batch, so find it.
  const first = withAmounts(amountsFor(provisionalGas(req.payments.length, kind === "upgrade")).amounts);
  const announcements = req.announcements ?? [];
  const encode = (payments: typeof first) => encodeBatch(payments, payments.length === req.payments.length ? announcements : []);
  const simulate = (payments: typeof first, gas?: bigint) =>
    rpc.request<Hex>("eth_call", [{ from, to: from, data: encode(payments), ...(gas !== undefined ? { gas: toQuantity(gas) } : {}) }, tag, ...(delegated ? [delegated] : [])]);
  try {
    await simulate(first);
  } catch (e) {
    for (const [i, p] of first.entries()) {
      const alone = await simulate([p]).then(() => true, () => false);
      if (!alone) throw new TransferError("SIMULATION_FAILED", `Payment ${i + 1} (to ${p.to}) fails on its own, so the batch would fail. Remove that recipient and try again.`);
    }
    throw new TransferError("SIMULATION_FAILED", `The batch fails as a whole (${errorOf(e)}). Nothing was prepared.`);
  }

  // 2. Gas: start from the node's estimate (asked as if delegated for the first batch) with a buffer,
  //    but never trust it: a node can ignore the delegation override and estimate a call to an empty
  //    account. The verified simulation must succeed with exactly the gas the transaction will have
  //    for execution; if it doesn't, double the limit (the fee reserve, and so the amounts, follow).
  const authorizations = kind === "upgrade" ? 1 : 0;
  const estimate = fromQuantity(await rpc.request<string>("eth_estimateGas", [{ from, to: from, data: encode(first), value: "0x0" }, "latest", ...(delegated ? [delegated] : [])]));
  let gas = (estimate * (100n + GAS_BUFFER_PERCENT)) / 100n + AUTHORIZATION_GAS * BigInt(authorizations);
  let final = amountsFor(gas);
  let payments = withAmounts(final.amounts);
  let data = encode(payments);
  for (let attempt = 1; ; attempt++) {
    const execution = executionGas(gas, data, authorizations);
    if (execution > 0n && (await simulate(payments, execution).then(() => true, () => false))) break;
    if (attempt === GAS_ATTEMPTS) throw new TransferError("SIMULATION_FAILED", `The batch doesn't fit in ${gas} gas. Nothing was prepared.`);
    gas *= 2n;
    final = amountsFor(gas);
    payments = withAmounts(final.amounts);
    data = encode(payments);
  }

  const base = {
    chainId: chain.numericId,
    nonce,
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    to: from,
    value: 0n,
    data,
  };
  const tx: TransactionSerializableEIP1559 | TransactionSerializableEIP7702 =
    kind === "plain"
      ? { type: "eip1559", ...base }
      : { type: "eip7702", ...base, authorizationList: [{ chainId: chain.numericId, address: DELEGATOR, nonce: nonce + 1, r: "0x0", s: "0x0", yParity: 0 }] };
  const unsigned = serializeUnsigned(tx);
  const approvalId = keccak256(unsigned);
  const totals: Record<string, bigint> = {};
  for (const p of payments) totals[p.asset] = (totals[p.asset] ?? 0n) + p.amount;
  return {
    id: approvalId,
    from,
    kind,
    unsigned,
    approvalId,
    expiresAt: (deps.now ?? Date.now)() + APPROVAL_WINDOW_MS,
    nonce,
    snapshot: { block, balances: Object.fromEntries(balances) },
    feeReserveWei: gas * fees.maxFeePerGas,
    payments: payments.map((p, i) => {
      const step = steps[i]!;
      const how = "fixed" in step.rule ? "fixed" : `${step.rule.percentBp / 100}% of ${p.asset === "ETH" ? `${formatUnits(final.before[i]!, 18)} ETH` : `${final.before[i]} units`}`;
      return { ...p, how };
    }),
    totals,
    publicRecipients: [...new Set(payments.map((p) => p.to))],
    tx,
  };
}

/** Gas limit for undoing the upgrade: 21,000 + 25,000 for the authorization, with room (Rust: at most 100,000). */
const REVOKE_GAS = 60_000n;
const revokeRequestSchema = z.object({ from: address }).strict();

/**
 * Undoing an account's batch upgrade: a type 4 call to itself with no ETH and no data, whose one
 * authorization (signature zeroed; Rust signs it) points at the zero address, which clears the
 * delegation. Only for an account delegated to the batch delegator; signed and broadcast as a batch.
 */
export async function prepareRevoke(deps: { rpc: RpcClient; chain: ChainConfig; now?: () => number }, request: unknown): Promise<PreparedBatch> {
  const { rpc, chain } = deps;
  const { from } = revokeRequestSchema.parse(request);
  await assertRpcChain(rpc, chain);
  const head = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!head?.number) throw new TransferError("RPC_ERROR", "The RPC returned no latest block.");
  const block = fromQuantity(head.number);
  const tag = toQuantity(block);
  const code = (await rpc.request<string>("eth_getCode", [from, tag])).toLowerCase();
  if (code !== DELEGATED_CODE) throw new TransferError("INVALID_INPUT", "This account isn't upgraded for batches, so there is nothing to undo.");
  const [balanceHex, nonceHex, fees] = await Promise.all([
    rpc.request<string>("eth_getBalance", [from, tag]),
    rpc.request<string>("eth_getTransactionCount", [from, "pending"]),
    readFees(rpc, tag),
  ]);
  const balance = fromQuantity(balanceHex);
  const feeReserveWei = REVOKE_GAS * fees.maxFeePerGas;
  if (balance < feeReserveWei) throw new TransferError("INSUFFICIENT_ETH", `Undoing the upgrade needs up to ${formatUnits(feeReserveWei, 18)} ETH for gas. Nothing was prepared.`);
  const nonce = Number(fromQuantity(nonceHex));
  const tx: TransactionSerializableEIP7702 = {
    type: "eip7702",
    chainId: chain.numericId,
    nonce,
    gas: REVOKE_GAS,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    to: from,
    value: 0n,
    data: "0x",
    authorizationList: [{ chainId: chain.numericId, address: zeroAddress, nonce: nonce + 1, r: "0x0", s: "0x0", yParity: 0 }],
  };
  const unsigned = serializeUnsigned(tx);
  const approvalId = keccak256(unsigned);
  return {
    id: approvalId,
    from,
    kind: "revoke",
    unsigned,
    approvalId,
    expiresAt: (deps.now ?? Date.now)() + APPROVAL_WINDOW_MS,
    nonce,
    snapshot: { block, balances: { ETH: balance } },
    feeReserveWei,
    payments: [],
    totals: {},
    publicRecipients: [],
    tx,
  };
}

/** Most calldata the agent's own calls may carry (Rust: signing/grant.rs MAX_CALL_DATA); nodes refuse transactions over 128 KiB. */
export const MAX_CALL_DATA_BYTES = 120_000;
/** The most gas one transaction may use (EIP-7825). */
const MAX_TX_GAS = 16_777_216n;
const ATOMIC_SWAP_DEADLINE_SECONDS = 1200n;
/** The reviewed venues an atomic swap may route through (Rust: signing/atomic_swap.rs ATOMIC_VENUES). */
const ATOMIC_VENUES = VENUES.filter((v) => (ATOMIC_VENUE_IDS as readonly string[]).includes(v.id) && v.weth === WETH_SEPOLIA);
/** What an atomic swap sells, where, and through which tokens (`path` in wrapped addresses). */
export interface AtomicRoute {
  tokenIn: Address;
  router: Address;
  path: Address[];
}
const EXECUTE_SELECTOR = encodeFunctionData({ abi: batchAbi, functionName: "execute", args: [BATCH_MODE, "0x"] }).slice(0, 10);
const callRequestSchema = z
  .object({ from: address, data: z.string().regex(/^0x[0-9a-fA-F]+$/).transform((d): Hex => `0x${d.slice(2).toLowerCase()}`) })
  .strict()
  .refine((r) => r.data.startsWith(EXECUTE_SELECTOR) && (r.data.length - 2) / 2 <= MAX_CALL_DATA_BYTES, "'data' must be an execute() call of at most 120,000 bytes");

/**
 * The agent's own calls, built by Rust (signing/grant.rs: disabling a schedule's grants, or the
 * freeze): a plain call to itself with exactly that calldata, no ETH. Only for an account already
 * upgraded (its grants exist). Simulated on proven state, with its gas proved there; the agent pays
 * the fee. Signed (Rust compares the calldata byte for byte) and broadcast like a batch.
 */
export async function prepareCall(deps: { rpc: RpcClient; chain: ChainConfig; now?: () => number }, request: unknown): Promise<PreparedBatch> {
  const parsed = callRequestSchema.safeParse(request);
  if (!parsed.success) throw new TransferError("INVALID_INPUT", `Bad request from the wallet core: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  return prepareEncodedCall(deps, parsed.data.from, parsed.data.data);
}

function approvalData(router: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, amount] });
}

const symbolOf = (token: Address) => TOKENS.find((t) => t.address === token)?.symbol ?? token;

// Every token on the route, the router and the delegator must match their reviewed pins
// (swap/atomicPins.json) at the checked block.
function checkAtomicSwapContracts(rpc: RpcClient, tag: string, route: AtomicRoute, reject: (message: string) => Error): Promise<void> {
  return checkPins(rpc, tag, route.path, [route.router, DELEGATOR], reject);
}

function readAtomicSwapAllowance(rpc: RpcClient, from: Address, route: AtomicRoute, tag: string): Promise<Hex> {
  return rpc.request<Hex>("eth_call", [{ to: route.tokenIn, data: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [from, route.router] }) }, tag]);
}

async function atomicSwapState(rpc: RpcClient, from: Address, route: AtomicRoute, amountIn: bigint, tag: string, code: string, broadcast = false): Promise<bigint> {
  const reject = (message: string) => new TransferError(broadcast ? "PRECHECK_FAILED" : "INVALID_INPUT", message);
  if (code !== "0x" && code !== DELEGATED_CODE) throw reject("The agent account uses an unexpected delegation.");
  const { tokenIn, router } = route;
  const [allowance, balance, approval, cleanup] = await Promise.all([
    readAtomicSwapAllowance(rpc, from, route, tag),
    rpc.request<Hex>("eth_call", [{ to: tokenIn, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [from] }) }, tag]),
    rpc.request<Hex>("eth_call", [{ from, to: tokenIn, data: approvalData(router, amountIn) }, tag]),
    rpc.request<Hex>("eth_call", [{ from, to: tokenIn, data: approvalData(router, 0n) }, tag]),
    checkAtomicSwapContracts(rpc, tag, route, reject),
  ]);
  if (decodeFunctionResult({ abi: erc20Abi, functionName: "allowance", data: allowance }) !== 0n) {
    throw reject("An existing router allowance must be reviewed and revoked before this atomic swap.");
  }
  const available = decodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", data: balance });
  if (available < amountIn) throw reject(`The agent account does not have enough ${symbolOf(tokenIn)} for this swap.`);
  if (![approval, cleanup].every((data) => decodeFunctionResult({ abi: erc20Abi, functionName: "approve", data }) === true)) {
    throw reject(`The ${symbolOf(tokenIn)} approval or allowance cleanup did not succeed in simulation.`);
  }
  return available;
}

const hashSchema = z.custom<Hex>((v) => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v));
const hexSchema = z.custom<Hex>((v) => typeof v === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(v));
const quantitySchema = z.string().regex(/^0x[0-9a-fA-F]+$/);
const atomicSwapStatusRequest = z.object({
  hash: hashSchema,
  from: address,
  tokenOut: z.string().transform((symbol, ctx) => {
    const token = getToken(symbol);
    if (!token) ctx.addIssue({ code: "custom", message: "unlisted output token" });
    return token?.address ?? NATIVE_ETH;
  }),
  minimumAmountOutRaw: z.string().regex(/^[1-9][0-9]{0,77}$/).transform(BigInt),
}).strict();
const settlementTx = z.object({
  hash: hashSchema,
  from: address,
  to: address,
  input: hexSchema,
  value: quantitySchema,
  blockNumber: quantitySchema.nullable(),
  blockHash: hashSchema.nullable(),
});
const settlementReceipt = z.object({
  transactionHash: hashSchema,
  blockNumber: quantitySchema,
  blockHash: hashSchema,
  status: quantitySchema,
  logs: z.array(z.object({ address, topics: z.array(hashSchema), data: hexSchema })),
});
const settlementEvents = parseAbi([
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Withdrawal(address indexed src, uint256 wad)",
]);

/** The route of a transaction that is exactly an atomic swap with these terms, or null. */
function matchesAtomicSwap(data: Hex, terms: z.infer<typeof atomicSwapStatusRequest>): AtomicRoute | null {
  const batch = decodeFunctionData({ abi: batchAbi, data });
  const [mode, calldata] = batch.args;
  if (mode.toLowerCase() !== BATCH_MODE) return null;
  const [calls] = decodeAbiParameters(executionsParam, calldata);
  if (calls.length !== 3) return null;
  const [approve, swap] = calls;
  const tokenIn = getAddress(approve!.target);
  const pin = PINS?.tokens.find((t) => t.address === tokenIn);
  const venue = ATOMIC_VENUES.find((v) => v.router === getAddress(swap!.target));
  const approval = decodeFunctionData({ abi: erc20Abi, data: approve!.callData });
  if (!pin || !venue || approval.functionName !== "approve") return null;
  const [, amountIn] = approval.args;
  if (amountIn <= 0n || amountIn > BigInt(pin.maxRaw)) return null;
  const outNative = terms.tokenOut === NATIVE_ETH;
  let path: readonly Address[];
  let fees: number[] = [];
  let deadline: bigint;
  if (venue.protocol === "UNISWAP_V3") {
    const multicall = decodeFunctionData({ abi: v3RouterAbi, data: swap!.callData });
    if (multicall.functionName !== "multicall" || !multicall.args[1][0]) return null;
    deadline = multicall.args[0];
    const step = decodeFunctionData({ abi: v3RouterAbi, data: multicall.args[1][0] });
    if (step.functionName === "exactInputSingle") {
      path = [step.args[0].tokenIn, step.args[0].tokenOut];
      fees = [step.args[0].fee];
    } else if (step.functionName === "exactInput") {
      const decoded = decodeV3Path(step.args[0].path);
      path = decoded.tokens;
      fees = decoded.fees;
    } else return null;
  } else {
    const call = decodeFunctionData({ abi: v2RouterAbi, data: swap!.callData });
    if (call.functionName !== (outNative ? "swapExactTokensForETH" : "swapExactTokensForTokens")) return null;
    path = call.args[2];
    deadline = call.args[4];
  }
  const route = { tokenIn, router: venue.router, path: path.map((a) => getAddress(a)) };
  if (route.path[0] !== tokenIn || route.path.at(-1) !== (outNative ? WETH_SEPOLIA : terms.tokenOut)) return null;
  // Rebuilt from the decoded route with the saved terms: any other recipient, minimum or call differs.
  const expectedSwap = buildSwapCalldata({
    protocol: venue.protocol, router: venue.router, path: route.path, fees,
    amountInRaw: amountIn, minOutRaw: terms.minimumAmountOutRaw, recipient: terms.from, deadline,
    inNative: false, outNative,
  });
  const same = data.toLowerCase() === encodeExecutions([
    { target: tokenIn, value: 0n, callData: approvalData(venue.router, amountIn) },
    { target: expectedSwap.to, value: expectedSwap.value, callData: expectedSwap.data },
    { target: tokenIn, value: 0n, callData: approvalData(venue.router, 0n) },
  ]).toLowerCase();
  return same ? route : null;
}

export interface AtomicSwapStatus {
  hash: Hex;
  status: "unknown" | "pending" | "success" | "reverted";
  blockNumber: string | null;
  blockHash: Hex | null;
  amountOutRaw?: string;
  tokenOut?: string;
}

/** Use only with the signing-policy verifier, or the explicit loopback test chain. */
export async function atomicSwapStatus(rpc: RpcClient | null, request: unknown): Promise<AtomicSwapStatus> {
  const terms = atomicSwapStatusRequest.parse(request);
  const base = { hash: terms.hash, blockNumber: null, blockHash: null };
  const unknown = { ...base, status: "unknown" } as const;
  if (!rpc) return unknown;
  try {
    const tx = settlementTx.safeParse(await rpc.request("eth_getTransactionByHash", [terms.hash]));
    if (!tx.success || tx.data.hash.toLowerCase() !== terms.hash.toLowerCase() || tx.data.from !== terms.from
      || tx.data.to !== terms.from || BigInt(tx.data.value) !== 0n) return unknown;
    const route = matchesAtomicSwap(tx.data.input, terms);
    if (!route) return unknown;
    if (tx.data.blockNumber === null || tx.data.blockHash === null) return { ...base, status: "pending" };

    const receipt = settlementReceipt.safeParse(await rpc.request("eth_getTransactionReceipt", [terms.hash]));
    if (!receipt.success) return unknown;
    const { blockHash, blockNumber: tag, logs, status, transactionHash } = receipt.data;
    if (blockHash.toLowerCase() !== tx.data.blockHash.toLowerCase() || BigInt(tag) !== BigInt(tx.data.blockNumber)
      || transactionHash.toLowerCase() !== terms.hash.toLowerCase()) return unknown;
    const included = { hash: terms.hash, blockHash, blockNumber: BigInt(tag).toString() };
    const head = await rpc.request<{ number?: Hex }>("eth_getBlockByNumber", ["latest", false]);
    if (!head?.number) return unknown;
    if (BigInt(head.number) < BigInt(tag) + BigInt(getChain("eip155:11155111").confirmations)) {
      return { ...included, status: "pending" };
    }
    if (BigInt(status) === 0n) return { ...included, status: "reverted" };
    if (BigInt(status) !== 1n) return unknown;

    const native = terms.tokenOut === NATIVE_ETH;
    const cleanupTopics = encodeEventTopics({ abi: settlementEvents, eventName: "Approval", args: { owner: terms.from, spender: route.router } });
    // ETH: the router unwraps WETH (Withdrawal from the router) and sends it on; a token: one Transfer to the account.
    const outputTopics = native
      ? encodeEventTopics({ abi: settlementEvents, eventName: "Withdrawal", args: { src: route.router } })
      : encodeEventTopics({ abi: settlementEvents, eventName: "Transfer", args: { to: terms.from } });
    const topicMatches = (actual: Hex[], expected: readonly (Hex | readonly Hex[] | null)[]) =>
      actual.length === expected.length && expected.every((topic, i) => topic === null || actual[i]?.toLowerCase() === topic);
    const outputToken = native ? WETH_SEPOLIA : terms.tokenOut;
    const output = logs.filter((log) => log.address === outputToken && topicMatches(log.topics, outputTopics));
    const amount = output.length === 1 && hashSchema.safeParse(output[0]?.data).success ? BigInt(output[0]!.data) : 0n;
    if (amount < terms.minimumAmountOutRaw || !logs.some((log) => log.address === route.tokenIn
      && log.data === toHex(0n, { size: 32 }) && topicMatches(log.topics, cleanupTopics))) return unknown;

    // The pinned router's unwrap transfers the full proven WETH withdrawal to the decoded recipient.
    const [allowance, code] = await Promise.all([
      readAtomicSwapAllowance(rpc, terms.from, route, tag),
      rpc.request<Hex>("eth_getCode", [terms.from, tag]),
      checkAtomicSwapContracts(rpc, tag, route, (message) => new Error(message)),
    ]);
    if (code !== DELEGATED_CODE || decodeFunctionResult({ abi: erc20Abi, functionName: "allowance", data: allowance }) !== 0n) return unknown;
    return { ...included, status: "success", amountOutRaw: amount.toString(), tokenOut: symbolOf(terms.tokenOut) };
  } catch {
    return unknown;
  }
}

/** The wallet core reviews this batch as an exact-input swap and checks all three calls independently. */
export async function prepareAtomicSwapBatch(
  deps: { rpc: RpcClient; chain: ChainConfig; now?: () => number },
  from: Address,
  quote: Quote,
): Promise<PreparedBatch> {
  const { best } = quote;
  const amountIn = BigInt(quote.amountInRaw);
  const minimum = BigInt(quote.minimumAmountOutRaw);
  const tokenIn = quote.tokenIn.address;
  const outNative = quote.tokenOut.address === NATIVE_ETH;
  const pinned = (a: Address) => PINS?.tokens.find((t) => t.address === a);
  const venue = ATOMIC_VENUES.find((v) => v.id === best.venueId);
  const path = best.path.map((a) => getAddress(a));
  const ok = venue !== undefined && best.router === venue.router && best.protocol === venue.protocol
    && path.length >= 2 && path.length <= 3 && new Set(path).size === path.length && path.every((a) => pinned(a))
    && path[0] === tokenIn && path.at(-1) === (outNative ? WETH_SEPOLIA : quote.tokenOut.address)
    && amountIn > 0n && amountIn <= BigInt(pinned(tokenIn)?.maxRaw ?? 0) && minimum > 0n;
  if (!ok) {
    throw new TransferError("INVALID_INPUT", "Atomic swaps sell a reviewed token, up to its limit, through Uniswap or SushiSwap with at most two hops.");
  }
  const route = { tokenIn, router: venue.router, path };
  const deadline = BigInt(Math.floor((deps.now ?? Date.now)() / 1000)) + ATOMIC_SWAP_DEADLINE_SECONDS;
  const swap = buildSwapCalldata({ protocol: best.protocol, router: best.router, path, fees: best.fees,
    amountInRaw: amountIn, minOutRaw: minimum, recipient: from, deadline, inNative: false, outNative });
  const data = encodeExecutions([
    { target: tokenIn, value: 0n, callData: approvalData(route.router, amountIn) },
    { target: swap.to, value: swap.value, callData: swap.data },
    { target: tokenIn, value: 0n, callData: approvalData(route.router, 0n) },
  ]);
  return prepareEncodedCall(deps, from, data, { ...route, amountIn, deadline, swap });
}

async function prepareEncodedCall(
  deps: { rpc: RpcClient; chain: ChainConfig; now?: () => number },
  from: Address,
  data: Hex,
  atomicSwap?: NonNullable<PreparedBatch["atomicSwap"]>,
): Promise<PreparedBatch> {
  const { rpc, chain } = deps;
  await assertRpcChain(rpc, chain);
  const head = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!head?.number) throw new TransferError("RPC_ERROR", "The RPC returned no latest block.");
  const block = fromQuantity(head.number);
  const tag = toQuantity(block);
  const code = (await rpc.request<string>("eth_getCode", [from, tag])).toLowerCase();
  const upgrade = atomicSwap !== undefined && code === "0x";
  if (!upgrade && code !== DELEGATED_CODE) {
    throw new TransferError("INVALID_INPUT", atomicSwap ? "The agent account uses an unexpected delegation." : "The agent account isn't upgraded, so it has no grants to revoke or freeze.");
  }
  const tokenBalance = atomicSwap ? await atomicSwapState(rpc, from, atomicSwap, atomicSwap.amountIn, tag, code) : undefined;
  const [balanceHex, nonceHex, fees] = await Promise.all([
    rpc.request<string>("eth_getBalance", [from, tag]),
    rpc.request<string>("eth_getTransactionCount", [from, "pending"]),
    readFees(rpc, tag),
  ]);
  const delegated = upgrade ? [{ [from]: { code: DELEGATED_CODE } }] : [];
  const simulate = (gas?: bigint) => rpc.request<Hex>("eth_call", [{ from, to: from, data, ...(gas !== undefined ? { gas: toQuantity(gas) } : {}) }, tag, ...delegated]);
  try {
    await simulate();
  } catch (e) {
    throw new TransferError("SIMULATION_FAILED", `The agent's transaction would fail (${errorOf(e)}). Nothing was prepared.`);
  }
  // The node's estimate is a starting point only: the verified simulation must succeed with exactly
  // the gas the transaction gives it.
  const estimate = fromQuantity(await rpc.request<string>("eth_estimateGas", [{ from, to: from, data, value: "0x0" }, "latest", ...delegated]));
  let gas = (estimate * (100n + GAS_BUFFER_PERCENT)) / 100n + (upgrade ? AUTHORIZATION_GAS : 0n);
  for (let attempt = 1; ; attempt++) {
    const execution = executionGas(gas, data, delegated.length);
    if (gas > MAX_TX_GAS) throw new TransferError("SIMULATION_FAILED", "The agent's transaction exceeds the maximum transaction gas.");
    if (execution > 0n && (await simulate(execution).then(() => true, () => false))) break;
    if (attempt === GAS_ATTEMPTS || gas * 2n > MAX_TX_GAS) throw new TransferError("SIMULATION_FAILED", `The agent's transaction doesn't fit in ${gas} gas. Nothing was prepared.`);
    gas *= 2n;
  }
  const balance = fromQuantity(balanceHex);
  const feeReserveWei = gas * fees.maxFeePerGas;
  if (balance < feeReserveWei) {
    throw new TransferError("INSUFFICIENT_ETH", `The agent account ${from} needs up to ${formatUnits(feeReserveWei, 18)} ETH for this transaction's gas. Top it up from your main account. Nothing was prepared.`);
  }
  const nonce = Number(fromQuantity(nonceHex));
  const base = { chainId: chain.numericId, nonce, gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, to: from, value: 0n, data };
  const tx: TransactionSerializableEIP1559 | TransactionSerializableEIP7702 = upgrade
    ? { type: "eip7702", ...base, authorizationList: [{ chainId: chain.numericId, address: DELEGATOR, nonce: nonce + 1, r: "0x0", s: "0x0", yParity: 0 }] }
    : { type: "eip1559", ...base };
  const unsigned = serializeUnsigned(tx);
  const approvalId = keccak256(unsigned);
  return {
    id: approvalId,
    from,
    kind: upgrade ? "upgrade" : "plain",
    unsigned,
    approvalId,
    expiresAt: (deps.now ?? Date.now)() + APPROVAL_WINDOW_MS,
    nonce,
    snapshot: { block, balances: { ETH: balance, ...(tokenBalance === undefined ? {} : { [atomicSwap!.tokenIn.toLowerCase()]: tokenBalance }) } },
    feeReserveWei,
    payments: [],
    totals: {},
    publicRecipients: [],
    tx,
    ...(atomicSwap ? { atomicSwap } : {}),
  };
}

/**
 * Rust's signed bytes, checked independently before they are held for broadcast: the same
 * transaction field for field (for the first batch, with the authorization's signature put back to
 * zero, as approved), sent by the account, and the authorization signed by the account too.
 */
export async function verifySignedBatch(prepared: PreparedBatch, raw: Hex): Promise<{ hash: Hex }> {
  const parsed = parseTransaction(raw);
  const bad = (what: string) => new TransferError("TAMPERED", `The signed batch differs from the approved one (${what}). Nothing was broadcast.`);
  if (parsed.type !== (prepared.kind === "plain" ? "eip1559" : "eip7702")) throw bad("type");
  const sender = await recoverTransactionAddress({ serializedTransaction: raw as Parameters<typeof recoverTransactionAddress>[0]["serializedTransaction"] });
  if (getAddress(sender) !== prepared.from) throw bad("sender");
  if (parsed.type === "eip7702") {
    const [auth] = parsed.authorizationList ?? [];
    if (!auth || parsed.authorizationList!.length !== 1) throw bad("authorization");
    const authority = await recoverAuthorizationAddress({ authorization: auth });
    if (getAddress(authority) !== prepared.from) throw bad("authorization signer");
    const asApproved: TransactionSerializableEIP7702 = { ...(prepared.tx as TransactionSerializableEIP7702) };
    const signedFields: TransactionSerializableEIP7702 = {
      type: "eip7702",
      chainId: parsed.chainId!,
      nonce: parsed.nonce!,
      gas: parsed.gas!,
      maxFeePerGas: parsed.maxFeePerGas!,
      maxPriorityFeePerGas: parsed.maxPriorityFeePerGas!,
      to: parsed.to!,
      value: parsed.value ?? 0n,
      data: parsed.data ?? "0x",
      authorizationList: [{ chainId: auth.chainId, address: auth.address, nonce: auth.nonce, r: "0x0", s: "0x0", yParity: 0 }],
    };
    if (serializeUnsigned(signedFields) !== serializeUnsigned(asApproved)) throw bad("fields");
  } else {
    const signedFields: TransactionSerializableEIP1559 = {
      type: "eip1559",
      chainId: parsed.chainId!,
      nonce: parsed.nonce!,
      gas: parsed.gas!,
      maxFeePerGas: parsed.maxFeePerGas!,
      maxPriorityFeePerGas: parsed.maxPriorityFeePerGas!,
      to: parsed.to!,
      value: parsed.value ?? 0n,
      data: parsed.data ?? "0x",
    };
    if (serializeUnsigned(signedFields) !== prepared.unsigned) throw bad("fields");
  }
  return { hash: keccak256(raw) };
}

/**
 * Last checks, then exactly the signed bytes once (never re-signed, never changed): the account's next
 * nonce is still this batch's (if not, the batch may already be on the network: looked up by hash),
 * and the whole batch still succeeds on the latest state. A batch that would now fail (the balance
 * changed since the snapshot) is discarded: prepare it again with new numbers.
 */
export async function broadcastBatch(rpc: RpcClient, chain: ChainConfig, prepared: PreparedBatch, signed: { raw: Hex; hash: Hex }, options: BroadcastOptions = {}): Promise<BroadcastOutcome> {
  await assertRpcChain(rpc, chain);
  if (prepared.atomicSwap && await lookupTransaction(rpc, signed.hash) === "found") {
    return { status: "already-known", hash: signed.hash, detail: "This exact signed swap is already known to the network; it was not sent again." };
  }
  const pending = fromQuantity(await rpc.request<string>("eth_getTransactionCount", [prepared.from, "pending"]));
  if (pending !== BigInt(prepared.nonce)) {
    if ((await lookupTransaction(rpc, signed.hash)) === "found") {
      return { status: "already-known", hash: signed.hash, detail: "This exact signed batch is already known to the network; it was not sent again." };
    }
    throw new TransferError("PRECHECK_FAILED", `The account's next nonce changed (now ${pending}, approved ${prepared.nonce}): another transaction was sent. Nothing was broadcast; prepare the batch again.`);
  }
  // Undoing the upgrade pays no one: nothing to simulate. A batch must still run within its own gas.
  if (prepared.kind !== "revoke") {
    const delegated = prepared.kind === "upgrade" ? [{ [prepared.from]: { code: DELEGATED_CODE } }] : [];
    const data = prepared.tx.data ?? "0x";
    const gas = executionGas(prepared.tx.gas ?? 0n, data, prepared.kind === "upgrade" ? 1 : 0);
    let tag = "latest";
    if (prepared.atomicSwap) {
      if (Date.now() >= prepared.expiresAt || BigInt(Math.floor(Date.now() / 1000)) >= prepared.atomicSwap.deadline) {
        throw new TransferError("PRECHECK_FAILED", "The atomic swap expired. Prepare and review a fresh quote.");
      }
      const head = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["latest", false]);
      if (!head?.number) throw new TransferError("PRECHECK_FAILED", "The latest block could not be checked. Prepare and review the swap again.");
      tag = head.number;
      const code = (await rpc.request<Hex>("eth_getCode", [prepared.from, tag])).toLowerCase();
      if (code !== (prepared.kind === "upgrade" ? "0x" : DELEGATED_CODE)) {
        throw new TransferError("PRECHECK_FAILED", "The agent's delegation changed. Prepare and review the swap again.");
      }
      await atomicSwapState(rpc, prepared.from, prepared.atomicSwap, prepared.atomicSwap.amountIn, tag, code, true);
    }
    try {
      await rpc.request<Hex>("eth_call", [{ from: prepared.from, to: prepared.from, data, gas: toQuantity(gas) }, tag, ...delegated]);
    } catch {
      throw new TransferError("PRECHECK_FAILED", "The batch would now fail (the balance changed since it was prepared). It was discarded and nothing was broadcast; prepare it again with new numbers.");
    }
  }
  return sendOnce(rpc, signed.raw, signed.hash, options);
}

