// @pipeline sign
/** Verifies the Rust signer's transaction against the approved bytes before broadcast. */
import { keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, type Address, type Hex, type TransactionSerializableEIP1559 } from "viem";
import type { ChainConfig } from "../chain/config";
import { isExpired, TransferError, type PreparedTransfer, type UnsignedTransfer } from "./send";

/** secp256k1 n / 2: nodes reject signatures with a larger s (EIP-2). */
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export interface SignedTransfer {
  readonly chain: ChainConfig;
  readonly from: Address;
  readonly tx: Readonly<UnsignedTransfer>;
  readonly approvalId: Hex;
  /** Raw signed transaction (EIP-2718 type 2), ready for eth_sendRawTransaction. */
  readonly raw: Hex;
  /** keccak256(raw): the transaction hash, computed locally. */
  readonly hash: Hex;
}

/** An approved EIP-1559 transaction: a plain send (UnsignedTransfer) or a swap step (swap/execute.ts). */
export type ApprovedTx = Omit<UnsignedTransfer, "data" | "accessList"> & { data: Hex; accessList?: [] };

/** Differences between a raw signed transaction and the approved one. An empty list means they match. */
export function transferFieldMismatches(raw: Hex, approved: Readonly<ApprovedTx>): string[] {
  let parsed: ReturnType<typeof parseTransaction>;
  try {
    parsed = parseTransaction(raw);
  } catch (e) {
    return [`signed transaction could not be parsed (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`];
  }
  if (parsed.type !== "eip1559") return [`type is ${parsed.type}, approved eip1559`];

  const problems: string[] = [];
  const same = (name: string, got: unknown, want: unknown) => {
    if (got !== want) problems.push(`${name} is ${String(got)}, approved ${String(want)}`);
  };
  same("chainId", parsed.chainId, approved.chainId);
  same("nonce", parsed.nonce ?? 0, approved.nonce);
  same("to", (parsed.to ?? "").toLowerCase(), approved.to.toLowerCase());
  same("value", parsed.value ?? 0n, approved.value);
  same("data", (parsed.data ?? "0x").toLowerCase(), approved.data.toLowerCase());
  same("gas", parsed.gas, approved.gas);
  same("maxFeePerGas", parsed.maxFeePerGas, approved.maxFeePerGas);
  same("maxPriorityFeePerGas", parsed.maxPriorityFeePerGas, approved.maxPriorityFeePerGas);
  if ((parsed.accessList ?? []).length !== 0) problems.push("access list is not empty");

  if (!parsed.r || !parsed.s || (parsed.yParity !== 0 && parsed.yParity !== 1)) problems.push("signature is missing or incomplete");
  else if (BigInt(parsed.s) > SECP256K1_HALF_N) problems.push("signature s-value is not canonical (high s)");

  // The unsigned part of what will be broadcast must hash to exactly what the user approved
  const { r: _r, s: _s, v: _v, yParity: _y, ...unsigned } = parsed;
  if (keccak256(serializeTransaction(unsigned as TransactionSerializableEIP1559)) !== keccak256(serializeTransaction({ ...approved, accessList: [] }))) {
    problems.push("unsigned transaction hash differs from the approval id");
  }
  return problems;
}

/** Throws VERIFICATION_FAILED unless `raw` is the approved transaction, signed by `prepared.from`. */
export async function verifySignedTransfer(raw: Hex, prepared: PreparedTransfer): Promise<void> {
  const problems = transferFieldMismatches(raw, prepared.tx);
  if (problems.length) {
    throw new TransferError("VERIFICATION_FAILED", `The signed transaction does not match what you approved: ${problems.join("; ")}. Nothing was broadcast.`);
  }
  let sender: Address;
  try {
    sender = await recoverTransactionAddress({ serializedTransaction: raw as Parameters<typeof recoverTransactionAddress>[0]["serializedTransaction"] });
  } catch {
    throw new TransferError("VERIFICATION_FAILED", "Could not recover the sender from the signed transaction. Nothing was broadcast.");
  }
  if (sender.toLowerCase() !== prepared.from.toLowerCase()) {
    throw new TransferError("VERIFICATION_FAILED", `The signed transaction is from ${sender}, not ${prepared.from}. Nothing was broadcast.`);
  }
}

/**
 * A transfer signed by the wallet core (Rust), accepted only if the approval hasn't expired and the
 * bytes are exactly the approved transfer from `prepared.from` (verifySignedTransfer). Never re-signs.
 */
export async function acceptSignedTransfer(prepared: PreparedTransfer, raw: Hex, now: () => number = Date.now): Promise<SignedTransfer> {
  if (isExpired(prepared, now())) {
    throw new TransferError("EXPIRED", "The approval expired (more than 2 minutes passed). Nothing was broadcast; prepare it again for a fresh preview.");
  }
  await verifySignedTransfer(raw, prepared);
  return Object.freeze({ chain: prepared.chain, from: prepared.from, tx: prepared.tx, approvalId: prepared.approvalId, raw, hash: keccak256(raw) });
}
