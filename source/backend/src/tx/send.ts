/**
 * Prepares a native ETH transfer for approval: everything that happens BEFORE signing.
 *
 *   1. local checks: supported network, recipient (EIP-55 checksum, not zero), amount (exact wei)
 *   2. eth_chainId must be the expected chain
 *   3. pin one block; read balance, nonces (latest + pending), recipient code, fee history, tip
 *   4. recipient must have no code (contracts and EIP-7702-delegated accounts are not supported)
 *   5. gas from eth_estimateGas: 21,000 is used exactly; any other estimate up to MAX_TRANSFER_GAS
 *      (current Sepolia charges ~207k for the first transfer to a never-used address, 12k to
 *      yourself) gets a GAS_BUFFER_PERCENT buffer and a warning; above the cap stops
 *   6. fees: next base fee from eth_feeHistory, tip = max(node suggestion, median recent tip),
 *      maxFeePerGas = 2 × next base fee + tip (same headroom rule as tx/fee.ts)
 *   7. balance must cover value + gas × maxFeePerGas (rejected, not warned)
 *   8. eth_call with every final field (simulation)
 *   9. serialize (EIP-1559, viem) and freeze; approvalId = keccak256(unsigned bytes), which is
 *      exactly the hash the wallet core signs
 *
 * All amounts are bigint wei. Nothing here signs or sends; the result is immutable, and anything
 * that changes after approval stops the send in tx/sign.ts or tx/broadcast.ts.
 *
 * Node-only alongside tx/sign.ts and tx/broadcast.ts (uses viem for serialization and hashing).
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, isAddress, keccak256, parseAbi, serializeTransaction, type Address, type Hex, type TransactionSerializableEIP1559 } from "viem";
import { formatUnits, getEthBalance } from "../chain/balances";
import type { ChainConfig } from "../chain/config";
import { fromQuantity, toQuantity } from "../chain/encoding";
import { assertRpcChain, isSupportedChain, WrongChainError } from "../chain/endpoint";
import { RpcError, type RpcClient } from "../chain/rpc";
import { getToken, NATIVE_ETH } from "../swap/aggregator";
import { buildTx } from "./build";
import { isPlainAccount } from "./delegator";
import { ETH_DECIMALS, parseUnits } from "./units";

const erc20TransferAbi = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
]);

/** The classic cost of a plain ETH transfer to an existing account without code; used exactly, no buffer. */
export const STANDARD_TRANSFER_GAS = 21_000n;
/**
 * Highest gas estimate accepted for a plain transfer. TODO(limits): temporary, widened for testing
 * on Sepolia, where a first transfer to a never-used address currently estimates ~207k.
 */
export const MAX_TRANSFER_GAS = 300_000n;
/** Extra gas on any estimate other than 21,000 (same margin as tx/fee.ts); unused gas is not charged. */
export const GAS_BUFFER_PERCENT = 20n;
const MAX_GAS_LIMIT = MAX_TRANSFER_GAS + (MAX_TRANSFER_GAS * GAS_BUFFER_PERCENT) / 100n;
/** How long a preview may be approved for; after that, run the command again for fresh numbers. */
export const APPROVAL_WINDOW_MS = 2 * 60 * 1000;
/** Blocks of fee history used for the tip and the base-fee sanity check. */
export const FEE_HISTORY_BLOCKS = 10;
/** Reward percentile asked from eth_feeHistory (the median tip of each block). */
const TIP_PERCENTILE = 50;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export type TransferErrorCode =
  | "INVALID_INPUT" // bad recipient, amount or account
  | "UNSUPPORTED_NETWORK"
  | "WRONG_CHAIN" // the RPC is on a different chain
  | "UNSUPPORTED_RECIPIENT" // recipient has code
  | "INSUFFICIENT_ETH"
  | "GAS_ESTIMATE" // estimation failed or was not exactly 21,000
  | "FEE_DATA" // fee data missing or inconsistent
  | "SIMULATION_FAILED"
  | "RPC_ERROR"
  | "EXPIRED" // approval window passed
  | "TAMPERED" // the prepared transaction no longer matches its approval id
  | "SIGNING_FAILED"
  | "VERIFICATION_FAILED" // the signed transaction is not what was approved
  | "PRECHECK_FAILED"; // something changed between signing and broadcast; nothing was sent

export class TransferError extends Error {
  constructor(
    readonly code: TransferErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TransferError";
  }
}

/** The unsigned EIP-1559 transaction exactly as it will be signed. Frozen once prepared. */
export type UnsignedTransfer = TransactionSerializableEIP1559 & {
  type: "eip1559";
  chainId: number;
  nonce: number;
  to: Address;
  value: bigint;
  data: Hex;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  accessList: [];
};

export interface FeeSuggestion {
  /** Base fee of the next block (from eth_feeHistory). */
  baseFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  /** Where the tip came from, for the preview. */
  tipSource: "node" | "fee history";
}

export interface PreparedTokenTransfer {
  readonly symbol: string;
  readonly address: Address;
  readonly decimals: number;
  readonly recipient: Address;
  readonly amount: string;
  readonly amountRaw: bigint;
  readonly tokenBalance: bigint;
}

export interface PreparedTransfer {
  readonly chain: ChainConfig;
  /** Checksummed sender. */
  readonly from: Address;
  readonly tx: Readonly<UnsignedTransfer>;
  /** serializeTransaction(tx): the bytes handed to the wallet core. */
  readonly unsignedSerialized: Hex;
  /** keccak256(unsignedSerialized): the EIP-1559 signing hash, shown to the user as the approval id. */
  readonly approvalId: Hex;
  readonly balance: bigint;
  readonly blockNumber: bigint;
  readonly gasEstimate: bigint;
  readonly fees: Readonly<FeeSuggestion>;
  /** gas × (next base fee + tip): what the transfer will most likely cost. */
  readonly estimatedFee: bigint;
  /** gas × maxFeePerGas: the most it can cost. */
  readonly maxFee: bigint;
  /** value + maxFee: what the balance must cover. */
  readonly maxTotal: bigint;
  readonly warnings: readonly string[];
  readonly preparedAt: number;
  readonly expiresAt: number;
  readonly token?: PreparedTokenTransfer;
}

export interface TransferRequest {
  from: string;
  to: string;
  /** Amount as a plain decimal string, e.g. "0.01". */
  amount: string;
  /** Optional token symbol or Sepolia contract address (defaults to native "ETH"). */
  token?: string;
}

/** "0.01" -> 10000000000000000n. Rejects zero, signs, exponents, spaces and more than 18 decimals. */
export function parseEthAmount(amount: string): bigint {
  let wei: bigint;
  try {
    wei = parseUnits(amount, ETH_DECIMALS);
  } catch (e) {
    throw new TransferError("INVALID_INPUT", `Amount: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (wei <= 0n) throw new TransferError("INVALID_INPUT", "Amount must be greater than zero.");
  return wei;
}

/** Validates the recipient (format, EIP-55 checksum, not the zero address). Returns it checksummed. */
export function validateRecipient(to: string, from?: string): { to: Address; warnings: string[] } {
  if (typeof to !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(to)) {
    throw new TransferError("INVALID_INPUT", "Recipient must be an address: 0x followed by 40 hex characters.");
  }
  if (!isAddress(to)) {
    throw new TransferError("INVALID_INPUT", "Recipient address checksum is wrong (mixed-case letters don't match). Check it for typos.");
  }
  if (to.toLowerCase() === ZERO_ADDRESS) throw new TransferError("INVALID_INPUT", "Recipient is the zero address; ETH sent there is lost.");
  const warnings: string[] = [];
  if (from && to.toLowerCase() === from.toLowerCase()) warnings.push("You are sending to your own address: only the fee will be spent.");
  return { to: getAddress(to), warnings };
}

/**
 * Picks EIP-1559 fees from fee history (pure function, no RPC).
 *   baseFeePerGas: oldest…newest block, then the NEXT block's base fee (eth_feeHistory format)
 *   rewards:       each block's median tip
 *   nodeTip:       eth_maxPriorityFeePerGas, or null if the node doesn't support it
 * Never guesses: missing or inconsistent data throws FEE_DATA.
 */
export function suggestFees(history: { baseFeePerGas: bigint[]; rewards: bigint[] }, nodeTip: bigint | null): FeeSuggestion {
  const fees = history.baseFeePerGas;
  if (fees.length < 2) throw new TransferError("FEE_DATA", "The RPC returned no base-fee history.");
  const next = fees[fees.length - 1]!;
  const newest = fees[fees.length - 2]!;
  if (next <= 0n) throw new TransferError("FEE_DATA", "The RPC reported no EIP-1559 base fee.");
  // Protocol rule: the base fee moves by at most 1/8 per block (+1 wei minimum step when rising).
  if (next > newest + newest / 8n + 1n || next < newest - newest / 8n) {
    throw new TransferError("FEE_DATA", "The RPC's next base fee is inconsistent with the previous block (more than 12.5% change). Not continuing.");
  }
  const sorted = history.rewards.filter((r) => r >= 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : null;
  if (nodeTip === null && median === null) {
    throw new TransferError("FEE_DATA", "The RPC gave no priority-fee data (no eth_maxPriorityFeePerGas, no fee-history rewards). Not guessing a fee.");
  }
  let tip: bigint;
  let tipSource: FeeSuggestion["tipSource"];
  if (nodeTip !== null && (median === null || nodeTip >= median)) {
    // XI-06r: the node's tip, but never more than 10× what recent blocks paid (an RPC can't inflate the fee).
    tip = median !== null && nodeTip > 10n * median ? 10n * median : nodeTip;
    tipSource = "node";
  } else {
    tip = median!;
    tipSource = "fee history";
  }
  return { baseFeePerGas: next, maxPriorityFeePerGas: tip, maxFeePerGas: 2n * next + tip, tipSource };
}

/** keccak256 of the unsigned serialized transaction: the hash the wallet core signs, used as the approval id. */
export function approvalIdOf(tx: Readonly<UnsignedTransfer>): Hex {
  return keccak256(serializeTransaction(tx as UnsignedTransfer));
}

export function isExpired(prepared: PreparedTransfer, now: number = Date.now()): boolean {
  return now > prepared.expiresAt;
}

/** Field-level rules every prepared transfer must satisfy. Throws INVALID_INPUT/TAMPERED-style errors. */
export function assertValidTransfer(tx: Readonly<UnsignedTransfer>, isErc20: boolean = false): void {
  const problems: string[] = [];
  if (tx.type !== "eip1559") problems.push("type must be eip1559");
  if (!Number.isSafeInteger(tx.chainId) || tx.chainId <= 0) problems.push("invalid chain id");
  if (!Number.isSafeInteger(tx.nonce) || tx.nonce < 0) problems.push("invalid nonce");
  if (typeof tx.to !== "string" || !isAddress(tx.to) || tx.to.toLowerCase() === ZERO_ADDRESS) problems.push("invalid recipient");
  if (isErc20) {
    if (typeof tx.value !== "bigint" || tx.value !== 0n) problems.push("ERC-20 transfer must send 0 ETH");
    if (typeof tx.data !== "string" || !/^0xa9059cbb[0-9a-fA-F]{128}$/.test(tx.data)) problems.push("invalid ERC-20 transfer calldata");
  } else {
    if (typeof tx.value !== "bigint" || tx.value <= 0n) problems.push("amount must be > 0");
    if (tx.data !== "0x") problems.push("data must be empty for a plain transfer");
  }
  if (typeof tx.gas !== "bigint" || tx.gas <= 0n || tx.gas > MAX_GAS_LIMIT) problems.push(`gas must be between 1 and ${MAX_GAS_LIMIT}`);
  if (typeof tx.maxPriorityFeePerGas !== "bigint" || tx.maxPriorityFeePerGas < 0n) problems.push("invalid priority fee");
  if (typeof tx.maxFeePerGas !== "bigint" || tx.maxFeePerGas <= 0n || tx.maxFeePerGas < tx.maxPriorityFeePerGas) problems.push("invalid max fee");
  if (!Array.isArray(tx.accessList) || tx.accessList.length !== 0) problems.push("access list must be empty");
  if (problems.length) throw new TransferError("INVALID_INPUT", `Invalid transaction: ${problems.join("; ")}.`);
}

type FeeHistory = { baseFeePerGas?: unknown; reward?: unknown };

function parseFeeHistory(raw: FeeHistory | null): { baseFeePerGas: bigint[]; rewards: bigint[] } {
  if (!raw || !Array.isArray(raw.baseFeePerGas)) throw new TransferError("FEE_DATA", "The RPC returned no fee history.");
  const baseFeePerGas = raw.baseFeePerGas.map((x) => fromQuantity(x));
  const rewards = Array.isArray(raw.reward)
    ? raw.reward.flatMap((r) => (Array.isArray(r) && r.length > 0 ? [fromQuantity(r[0])] : []))
    : [];
  return { baseFeePerGas, rewards };
}

function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);
}

function formatWei(wei: bigint): string {
  return `${formatUnits(wei, ETH_DECIMALS)} ETH`;
}

async function optionalTip(rpc: RpcClient): Promise<bigint | null> {
  try {
    return fromQuantity(await rpc.request<string>("eth_maxPriorityFeePerGas"));
  } catch (e) {
    if (e instanceof RpcError && e.code !== undefined && e.code < 0) return null; // node answered: not supported
    throw e; // transport problem: don't silently continue
  }
}

/** The fee suggestion at block `tag` (fee history and the node's tip), as for a send; used by batches. */
export async function readFees(rpc: RpcClient, tag: string): Promise<FeeSuggestion> {
  const [raw, tip] = await Promise.all([
    rpc.request<FeeHistory | null>("eth_feeHistory", [toQuantity(FEE_HISTORY_BLOCKS), tag, [TIP_PERCENTILE]]),
    optionalTip(rpc),
  ]);
  return suggestFees(parseFeeHistory(raw), tip);
}

async function readTransferSnapshot(rpc: RpcClient, from: Address, to: Address) {
  const block = await rpc.request<{ number?: string; baseFeePerGas?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!block?.number) throw new TransferError("RPC_ERROR", "The RPC returned no latest block.");
  if (!block.baseFeePerGas) throw new TransferError("FEE_DATA", "The latest block has no EIP-1559 base fee.");
  const blockNumber = fromQuantity(block.number);
  const blockBaseFee = fromQuantity(block.baseFeePerGas);
  const tag = toQuantity(blockNumber);

  const [balance, latestNonceHex, pendingNonceHex, code, rawHistory, nodeTip] = await Promise.all([
    getEthBalance(rpc, from, blockNumber),
    rpc.request<string>("eth_getTransactionCount", [from, tag]),
    rpc.request<string>("eth_getTransactionCount", [from, "pending"]),
    rpc.request<string>("eth_getCode", [to, tag]),
    rpc.request<FeeHistory | null>("eth_feeHistory", [toQuantity(FEE_HISTORY_BLOCKS), tag, [TIP_PERCENTILE]]),
    optionalTip(rpc),
  ]);
  return { blockNumber, blockBaseFee, balance, latestNonceHex, pendingNonceHex, code, rawHistory, nodeTip };
}

function isBeyondRpcHead(error: unknown): boolean {
  return error instanceof RpcError && /\brequest beyond head block\b/i.test(error.message);
}

/**
 * Builds, checks and simulates the transfer, and returns it frozen for the preview. Throws
 * TransferError with a code for every expected problem. Never signs or broadcasts.
 */
export async function prepareEthTransfer(
  deps: { rpc: RpcClient; chain: ChainConfig; now?: () => number },
  request: TransferRequest,
): Promise<PreparedTransfer> {
  const { rpc, chain } = deps;
  const now = deps.now ?? Date.now;

  // 1. Local checks first: nothing is fetched for an input that can't be sent
  if (!isSupportedChain(chain)) throw new TransferError("UNSUPPORTED_NETWORK", `Sending on ${chain.name} is not supported; only Sepolia is.`);
  if (typeof request.from !== "string" || !isAddress(request.from, { strict: false })) {
    throw new TransferError("INVALID_INPUT", "Sender is not a valid address.");
  }
  const from = getAddress(request.from);
  const rawTok = request.token?.trim() || "ETH";
  const isErc20 = rawTok.toUpperCase() !== "ETH";
  const tok = isErc20 ? getToken(rawTok) : undefined;
  if (isErc20 && (!tok || tok.address === NATIVE_ETH)) {
    throw new TransferError("INVALID_INPUT", `Token '${rawTok}' is not a supported Sepolia ERC-20 token.`);
  }
  let tokenAmountRaw = 0n;
  let value = 0n;
  if (isErc20 && tok) {
    try {
      tokenAmountRaw = parseUnits(request.amount, tok.decimals);
    } catch (e) {
      throw new TransferError("INVALID_INPUT", `Amount: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (tokenAmountRaw <= 0n) throw new TransferError("INVALID_INPUT", "Amount must be greater than zero.");
  } else {
    value = parseEthAmount(request.amount);
  }
  const recipient = validateRecipient(request.to, from);
  const to = recipient.to;
  const warnings = [...recipient.warnings];

  try {
    // 2. Right chain?
    try {
      await assertRpcChain(rpc, chain);
    } catch (e) {
      if (e instanceof WrongChainError) throw new TransferError("WRONG_CHAIN", `${e.message} Not continuing.`);
      throw e;
    }

    // 3. Pin one block so balance, nonce, code and fees come from the same moment
    let snapshot;
    try {
      snapshot = await readTransferSnapshot(rpc, from, to);
    } catch (e) {
      if (!isBeyondRpcHead(e)) throw e;
      // A provider may route the pinned reads to a node behind the one that served "latest".
      // Discard all reads from that attempt and re-pin once to keep the checks consistent.
      try {
        snapshot = await readTransferSnapshot(rpc, from, to);
      } catch (retryError) {
        if (!isBeyondRpcHead(retryError)) throw retryError;
        throw new TransferError("RPC_ERROR", "The Sepolia RPC nodes disagree on the latest block. Wait a moment and try again.");
      }
    }
    const { blockNumber, blockBaseFee, balance, latestNonceHex, pendingNonceHex, code, rawHistory, nodeTip } = snapshot;

    // 4. Recipient must be a plain account, or one delegated to PAWS' batch delegator (another PAWS
    //    account after its first batch): its receive() only accepts the ETH
    if (typeof code !== "string" || !/^0x[0-9a-fA-F]*$/.test(code)) throw new TransferError("RPC_ERROR", "The RPC returned malformed code for the recipient.");
    if (!isPlainAccount(code)) {
      if (/^0xef0100/i.test(code)) {
        throw new TransferError("UNSUPPORTED_RECIPIENT", "The recipient is an EIP-7702 delegated account: sending ETH would run its delegated code. Not supported in this version.");
      }
      throw new TransferError("UNSUPPORTED_RECIPIENT", "The recipient is a contract: sending ETH would run its code. Only plain accounts are supported in this version.");
    }

    // Nonce: the next free one, counting this account's pending transactions
    const latestNonce = fromQuantity(latestNonceHex);
    const pendingNonce = fromQuantity(pendingNonceHex);
    if (pendingNonce < latestNonce) throw new TransferError("RPC_ERROR", "The RPC returned inconsistent nonces (pending below latest). Try again.");
    if (pendingNonce > BigInt(Number.MAX_SAFE_INTEGER)) throw new TransferError("RPC_ERROR", "The RPC returned an impossible nonce.");
    if (pendingNonce > latestNonce) {
      const n = pendingNonce - latestNonce;
      warnings.push(`${n} earlier transaction${n === 1n ? " from this account is" : "s from this account are"} still pending and will be processed first. If an earlier send's status is unknown, check it before sending again.`);
    }

    // 6. Fees (before gas so a fee problem stops early)
    const history = parseFeeHistory(rawHistory);
    if (history.baseFeePerGas.length >= 2 && history.baseFeePerGas[history.baseFeePerGas.length - 2] !== blockBaseFee) {
      throw new TransferError("FEE_DATA", "The RPC returned inconsistent fee data for the same block. Try again.");
    }
    const fees = suggestFees(history, nodeTip);

    if (!isErc20 && balance < value) {
      throw new TransferError("INSUFFICIENT_ETH", `Balance ${formatWei(balance)} is less than the amount ${formatWei(value)}.`);
    }
    let tokenBalance = 0n;
    let callData: Hex = "0x";
    let txTo: Address = to;
    if (isErc20 && tok) {
      const balHex = await rpc.request<Hex>("eth_call", [
        { to: tok.address, data: encodeFunctionData({ abi: erc20TransferAbi, functionName: "balanceOf", args: [from] }) },
        toQuantity(blockNumber),
      ]);
      tokenBalance = decodeFunctionResult({ abi: erc20TransferAbi, functionName: "balanceOf", data: balHex });
      if (tokenBalance < tokenAmountRaw) {
        throw new TransferError(
          "INSUFFICIENT_ETH",
          `${tok.symbol} balance ${formatUnits(tokenBalance, tok.decimals)} ${tok.symbol} is less than ${request.amount} ${tok.symbol}.`,
        );
      }
      callData = encodeFunctionData({ abi: erc20TransferAbi, functionName: "transfer", args: [to, tokenAmountRaw] });
      txTo = tok.address;
    }

    // 5. Gas: always asked from the node, then checked against the plain-transfer limits
    let gasEstimate: bigint;
    try {
      gasEstimate = fromQuantity(await rpc.request<string>("eth_estimateGas", [{ from, to: txTo, value: toQuantity(value), data: callData }]));
    } catch (e) {
      throw new TransferError("GAS_ESTIMATE", `Gas estimation failed, so the transfer would fail: ${errorText(e)}`);
    }
    if (gasEstimate <= 0n || gasEstimate > MAX_TRANSFER_GAS) {
      throw new TransferError(
        "GAS_ESTIMATE",
        `The node estimated ${gasEstimate} gas, outside the accepted range for a transfer (1 to ${MAX_TRANSFER_GAS}). ` +
          "The recipient may be a special address, or the RPC data is inconsistent. Not sending.",
      );
    }
    let gas = gasEstimate;
    if (isErc20 || gasEstimate !== STANDARD_TRANSFER_GAS) {
      gas = gasEstimate + (gasEstimate * GAS_BUFFER_PERCENT) / 100n;
      if (!isErc20) {
        warnings.push(
          `Gas estimate is ${gasEstimate}, not the usual ${STANDARD_TRANSFER_GAS} (e.g. the first transfer to a never-used address, or a send to yourself). ` +
            `Gas limit ${gas} includes a ${GAS_BUFFER_PERCENT}% buffer; unused gas is not charged.`,
        );
      }
    }

    // 7. Can the balance cover the worst case?
    const maxFee = gas * fees.maxFeePerGas;
    const maxTotal = value + maxFee;
    if (balance < maxTotal) {
      throw new TransferError(
        "INSUFFICIENT_ETH",
        isErc20
          ? `ETH balance ${formatWei(balance)} cannot cover the maximum gas fee ${formatWei(maxFee)}.`
          : `Balance ${formatWei(balance)} cannot cover the amount plus the maximum fee: ${formatWei(value)} + ${formatWei(maxFee)} = ${formatWei(maxTotal)}.`,
      );
    }

    if (!isErc20) {
      // Build with the existing builder, then add the EIP-1559 fields
      const base = buildTx(chain, { type: "send_eth", from, to, amount: value });
      if (base.data !== "0x" || BigInt(base.value) !== value || base.to !== to.toLowerCase()) {
        throw new TransferError("INVALID_INPUT", "Transaction builder produced unexpected fields.");
      }
    }
    const tx = Object.freeze({
      type: "eip1559",
      chainId: chain.numericId,
      nonce: Number(pendingNonce),
      to: txTo,
      value,
      data: callData,
      gas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      accessList: Object.freeze([]) as unknown as [],
    } as UnsignedTransfer);
    assertValidTransfer(tx, isErc20);

    // 8. Simulate with every final field (most nodes also check value + gas × maxFee is affordable)
    try {
      const result = await rpc.request<string>("eth_call", [
        {
          from,
          to: txTo,
          value: toQuantity(value),
          data: callData,
          gas: toQuantity(gas),
          maxFeePerGas: toQuantity(fees.maxFeePerGas),
          maxPriorityFeePerGas: toQuantity(fees.maxPriorityFeePerGas),
        },
        "latest",
      ]);
      if (isErc20) {
        if (result !== "0x") {
          const ok = decodeFunctionResult({ abi: erc20TransferAbi, functionName: "transfer", data: result as Hex });
          if (!ok) throw new Error("ERC-20 transfer returned false");
        }
      } else if (result !== "0x") {
        throw new Error(`unexpected return data ${String(result).slice(0, 20)}`);
      }
    } catch (e) {
      throw new TransferError("SIMULATION_FAILED", `Simulation (eth_call) failed, so the transfer would fail: ${errorText(e)}`);
    }

    // 9. Serialize and freeze
    const unsignedSerialized = serializeTransaction(tx);
    const preparedAt = now();
    return Object.freeze({
      chain,
      from,
      tx,
      unsignedSerialized,
      approvalId: keccak256(unsignedSerialized),
      balance,
      blockNumber,
      gasEstimate,
      fees: Object.freeze(fees),
      estimatedFee: gas * (fees.baseFeePerGas + fees.maxPriorityFeePerGas),
      maxFee,
      maxTotal,
      warnings: Object.freeze(warnings),
      preparedAt,
      expiresAt: preparedAt + APPROVAL_WINDOW_MS,
      ...(isErc20 && tok
        ? {
            token: Object.freeze({
              symbol: tok.symbol,
              address: tok.address,
              decimals: tok.decimals,
              recipient: to,
              amount: request.amount,
              amountRaw: tokenAmountRaw,
              tokenBalance,
            }),
          }
        : {}),
    });
  } catch (e) {
    if (e instanceof TransferError) throw e;
    throw new TransferError("RPC_ERROR", `RPC problem while preparing the transfer: ${errorText(e)}`);
  }
}
