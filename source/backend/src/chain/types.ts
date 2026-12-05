/**
 * zod schemas (runtime checks) and TypeScript types for everything the reading pipeline and the
 * transaction builder pass around: balances, transfer logs, tracked transactions, fee estimates
 * and poller cursors.
 *
 * Data from the RPC, the AI model or storage is untrusted, so it is checked against these schemas
 * where it enters our code. Big numbers (wei, block numbers, nonces) are kept as decimal strings so
 * they survive JSON and storage without losing precision; code converts them to bigint to do math.
 *
 * Transaction states use exactly the names of the local database's tracked_transactions table
 * (frontend/src-tauri/schema/001_local_storage.sql), so moving from kv storage to that table later
 * needs no renaming.
 *
 * TODO(structure): the planned layout puts schemas in backend/src/schemas/. Move this file there
 * (e.g. schemas/chain.ts + one export line in schemas/index.ts) when convenient.
 */
import { z } from "zod";

/** 0x + 40 hex characters. */
export const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected an EVM address");
export type Address = z.infer<typeof Address>;

/** 0x + 64 hex characters (transaction or block hash). */
export const Hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected a 32-byte hash");
export type Hash = z.infer<typeof Hash>;

/** Any 0x-prefixed hex data. */
export const Hex = z.string().regex(/^0x[0-9a-fA-F]*$/, "expected 0x-prefixed hex");
export type Hex = z.infer<typeof Hex>;

/** Non-negative integer as a canonical decimal string ("0", "42", never "007"). */
export const UintString = z.string().regex(/^(0|[1-9][0-9]*)$/, "expected a decimal integer string");
export type UintString = z.infer<typeof UintString>;

/** CAIP-2 EVM chain id, e.g. "eip155:11155111". */
export const ChainId = z.string().regex(/^eip155:[1-9][0-9]*$/, "expected eip155:<id>");
export type ChainId = z.infer<typeof ChainId>;

/** An unsigned transaction: what tx/build.ts produces and tx/fee.ts estimates. */
export const TxRequest = z.object({
  from: Address,
  to: Address,
  value: UintString, // wei
  data: Hex,
});
export type TxRequest = z.infer<typeof TxRequest>;

/** One balance, as shown to the user and passed (as data) to the model. */
export const BalanceResult = z.object({
  chainId: ChainId,
  account: Address,
  token: z.union([Address, z.literal("ETH")]),
  symbol: z.string().max(16),
  decimals: z.number().int().min(0).max(255),
  rawAmount: UintString,
  formatted: z.string(),
  blockNumber: UintString,
  /** True when this token's balance didn't match what its Transfer logs said (see balances.ts). */
  irregular: z.boolean(),
});
export type BalanceResult = z.infer<typeof BalanceResult>;

export const TransferFlag = z.enum([
  "zero_value", // amount 0: common in address-poisoning attacks
  "self_transfer",
  "unknown_token", // not on our curated list
  "possible_poisoning", // counterparty looks like a saved contact but isn't
  "suspicious_metadata", // token name/symbol contained a URL or instruction-like text
]);
export type TransferFlag = z.infer<typeof TransferFlag>;

/** One Transfer event involving the user's address, after validation and classification. */
export const TransferLog = z.object({
  chainId: ChainId,
  blockNumber: UintString,
  blockHash: Hash,
  txHash: Hash,
  logIndex: z.number().int().nonnegative(),
  token: Address,
  from: Address,
  to: Address,
  rawAmount: UintString, // ERC-20 amount, or "1" for an NFT
  tokenId: UintString.optional(), // NFTs only
  type: z.enum(["erc20", "nft", "unknown"]),
  direction: z.enum(["in", "out", "self"]),
  flags: z.array(TransferFlag),
});
export type TransferLog = z.infer<typeof TransferLog>;

/** Same names as tracked_transactions.status in the local database. */
export const TxState = z.enum(["unknown", "pending", "included", "finalized", "dropped", "replaced"]);
export type TxState = z.infer<typeof TxState>;

/**
 * A transaction we are watching. Mirrors the tracked_transactions table, plus the fields we need
 * to verify it (to/value/data) and to spot a stuck fee (maxFeePerGas).
 */
export const TrackedTx = z.object({
  chainId: ChainId,
  txHash: Hash,
  from: Address,
  to: Address,
  value: UintString,
  data: Hex,
  nonce: UintString,
  maxFeePerGas: UintString.optional(),
  state: TxState,
  blockNumber: UintString.nullable(),
  blockHash: Hash.nullable(),
  /** 1 = success, 0 = reverted, null = not mined. Separate from state: a reverted tx can be finalized. */
  receiptStatus: z.union([z.literal(0), z.literal(1)]).nullable(),
  createdAt: z.number().int().nonnegative(), // Unix ms
  updatedAt: z.number().int().nonnegative(),
});
export type TrackedTx = z.infer<typeof TrackedTx>;

/** What the UI/model gets about a tracked transaction. Confirmations are computed, never stored. */
export const TxStatus = z.object({
  chainId: ChainId,
  txHash: Hash,
  state: TxState,
  receiptStatus: z.union([z.literal(0), z.literal(1)]).nullable(),
  blockNumber: UintString.nullable(),
  confirmations: z.number().int().nonnegative(),
  /** confirmations >= the chain's required confirmations. */
  isConfirmed: z.boolean(),
  warnings: z.array(z.string()),
});
export type TxStatus = z.infer<typeof TxStatus>;

/** Where a polling stream got to: a block number plus its hash, so a reorg can be detected later. */
export const PollCursor = z.object({
  blockNumber: UintString,
  blockHash: Hash,
});
export type PollCursor = z.infer<typeof PollCursor>;

/** Result of tx/fee.ts estimateFee(). All amounts in wei. */
export const FeeEstimate = z.object({
  gasUnits: UintString,
  gasLimit: UintString,
  baseFeePerGas: UintString,
  maxPriorityFeePerGas: UintString,
  maxFeePerGas: UintString,
  /** What the user will most likely pay. */
  expectedFee: UintString,
  /** Worst case. Use this, plus any ETH being sent, for spending-limit checks. */
  maxFee: UintString,
  blockNumber: UintString,
  warnings: z.array(z.string()),
});
export type FeeEstimate = z.infer<typeof FeeEstimate>;
