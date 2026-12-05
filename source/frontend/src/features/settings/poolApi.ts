import { native } from "@/lib/backend";
import { ethFromWei } from "./stealthApi";

export { ethFromWei };

export interface PoolStateSummary {
  chainId: number;
  blockNumber: number;
  blockHash: string;
  blockTimestamp: number;
  depositEnabled: boolean;
  minimumDepositWei: string;
  vettingFeeBps: number;
}

export interface PoolWithdrawalStateSummary {
  blockNumber: number;
  blockHash: string;
  vaultPaused: boolean;
  stateRoot: string;
  keystoreRoot: string;
  associationRoot: string;
  verifier: string;
  relay: string;
  aspStatus: "ready" | "unavailable";
  aspError?: string;
}

export interface PoolRegistrationStatusResult {
  owner: string;
  registration: string;
  /** While steps remain: what the pool account holds and what their gas can cost at most. */
  funding: { balanceWei: string; neededWei: string } | null;
  pool: PoolStateSummary;
}

export interface PoolRegistrationReview {
  step: string;
  owner: string;
  target: string;
  chainId: number;
  nonce: number;
  valueWei: string;
  maxFeeWei: string;
  digest: string;
  expiresAtMs: number;
}

export interface PoolDepositReview {
  kind: "deposit";
  owner: string;
  fromStealth: string;
  target: string;
  chainId: number;
  nonce: number;
  blockNumber: number;
  commitment: string;
  principalWei: string;
  vettingFeeWei: string;
  valueWei: string;
  gasLimit: number;
  maxFeeWei: string;
  digest: string;
  expiresAtMs: number;
}

export interface PoolDirectWithdrawReview {
  kind: "directWithdrawal";
  recipientMain: string;
  sender: string;
  target: string;
  commitment: string;
  inputNoteWei: string;
  netPayoutWei: string;
  relayFeeWei: string;
  expectedChangeWei: string;
  nonce: number;
  maxGas: number;
  maxNetworkFeeWei: string;
  digest: string;
  expiresAtMs: number;
}

export interface PoolRagequitReview {
  kind: "ragequit";
  owner: string;
  target: string;
  chainId: number;
  nonce: number;
  commitment: string;
  principalWei: string;
  valueWei: string;
  maxFeeWei: string;
  blockNumber: number;
  digest: string;
  expiresAtMs: number;
}

/** Registration gas sent from a stealth address to the pool account. */
export interface PoolFundingReview {
  kind: "funding";
  fromStealth: string;
  owner: string;
  valueWei: string;
  maxFeeWei: string;
  nonce: number;
  digest: string;
  expiresAtMs: number;
}

export interface PoolFoundNote {
  commitment: string;
  valueWei: string;
  transactionHash: string;
  blockNumber: number;
  createdAt: number;
}

export interface PoolScanResult {
  fromBlock: number;
  toBlock: number;
  notes: PoolFoundNote[];
}

export interface PoolSignedResult {
  hash: string;
  status: string;
  commitment?: string;
  fromStealth?: string;
  gasLimit?: number;
}

export interface PoolNoteStatusResult {
  owner: string;
  commitment: string;
  labelLeaf: string | null;
  valueWei: string;
  receiptCreatedAt: number;
  onChainCreatedAt: number;
  spent: boolean;
  spentAt: number;
  aspApproved: boolean;
  aspStatus: "approved" | "notIncluded" | "unavailable";
  aspDetail?: string | null;
  blockNumber: number;
}

export interface PoolPendingTransaction {
  hash: string;
  from: string;
  to: string;
  nonce: number;
}

export type PoolTxKind = "registration" | "deposit" | "withdrawal" | "ragequit" | "funding";

export type PoolPendingRecord =
  | { stage: "signed" | "released"; kind: PoolTxKind; transaction: PoolPendingTransaction }
  | null;

/** One listed note. `verified` notes carry their checked state; the others say why not. */
export type PoolNote =
  | ({ state: "verified" } & PoolNoteStatusResult & { txHash: string })
  | { state: "confirming"; txHash: string; commitment: string | null }
  | { state: "unverified"; txHash: string; commitment: string | null; detail: string };

export interface PoolNotesResult {
  owner: string;
  blockNumber: number;
  notes: PoolNote[];
}

/** The exact message Rust returns when the Privacy Pools session has ended (commands/pool/session.rs). */
export const POOL_LOCKED = "Privacy Pools is locked. Enter your PIN to continue.";

export function isPoolLocked(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(POOL_LOCKED);
}

export interface PoolReconcileResult {
  kind?: string;
  target?: string;
  hash?: string;
  status: string;
  detail?: string;
}

async function poolCall<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const raw = await native<string>(cmd, args);
  return JSON.parse(raw) as T;
}

/** Parses a command's JSON and checks it with `check`, so a shape change fails loudly here. */
async function checkedCall<T>(cmd: string, args: Record<string, unknown>, check: (v: unknown) => v is T): Promise<T> {
  const value: unknown = JSON.parse(await native<string>(cmd, args));
  if (!check(value)) throw new Error(`Unexpected ${cmd} response.`);
  return value;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const KINDS: readonly string[] = ["registration", "deposit", "withdrawal", "ragequit", "funding"];

export function isPendingRecord(v: unknown): v is PoolPendingRecord {
  if (v === null) return true;
  if (!isRecord(v) || !isRecord(v.transaction)) return false;
  return (
    (v.stage === "signed" || v.stage === "released") &&
    typeof v.kind === "string" &&
    KINDS.includes(v.kind) &&
    typeof v.transaction.hash === "string"
  );
}

function isNote(v: unknown): v is PoolNote {
  if (!isRecord(v) || typeof v.txHash !== "string") return false;
  if (v.state === "confirming") return true;
  if (v.state === "unverified") return typeof v.detail === "string";
  return (
    v.state === "verified" &&
    typeof v.commitment === "string" &&
    typeof v.valueWei === "string" &&
    typeof v.spent === "boolean" &&
    (v.aspStatus === "approved" || v.aspStatus === "notIncluded" || v.aspStatus === "unavailable")
  );
}

export function isNotesResult(v: unknown): v is PoolNotesResult {
  return isRecord(v) && typeof v.owner === "string" && Array.isArray(v.notes) && v.notes.every(isNote);
}

function isSession(v: unknown): v is { expiresAtMs: number | null } {
  return isRecord(v) && (v.expiresAtMs === null || typeof v.expiresAtMs === "number");
}

/** Converts a decimal ETH string (e.g. "0.004") into a base-10 wei string. */
export function weiFromEth(ethInput: string): string {
  const trimmed = ethInput.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error("Enter a valid positive ETH amount.");
  }
  const [whole = "0", frac = ""] = trimmed.split(".");
  if (frac.length > 18) {
    throw new Error("ETH amount supports at most 18 decimal places.");
  }
  const wei = BigInt(whole) * 10n ** 18n + BigInt(frac.padEnd(18, "0"));
  if (wei <= 0n) {
    throw new Error("Amount must be greater than zero.");
  }
  return wei.toString();
}

export function poolState(): Promise<PoolStateSummary> {
  return poolCall("pool_state");
}

export function poolWithdrawalState(): Promise<PoolWithdrawalStateSummary> {
  return poolCall("pool_withdrawal_state");
}

export function poolRegistrationStatus(
  wallet: string,
  pin: string | null = null,
): Promise<PoolRegistrationStatusResult> {
  return poolCall("pool_registration_status", { wallet, pin });
}

export function poolPrepareRegistration(
  wallet: string,
  pin: string | null = null,
): Promise<PoolRegistrationReview> {
  return poolCall("pool_prepare_registration", { wallet, pin });
}

export function poolApproveRegistration(
  wallet: string,
  digest: string,
  pin: string,
): Promise<PoolSignedResult> {
  return poolCall("pool_approve_registration", { wallet, digest, pin });
}

export function poolSubmitRegistration(
  wallet: string,
  hash: string,
  retry = false,
): Promise<Record<string, unknown>> {
  return poolCall("pool_submit_registration", { wallet, hash, retry });
}

export function poolPrepareDeposit(
  wallet: string,
  from: string,
  amountWei: string,
  pin: string | null = null,
): Promise<PoolDepositReview> {
  return poolCall("pool_prepare_deposit", { wallet, from, amountWei, pin });
}

export function poolApproveDeposit(
  wallet: string,
  digest: string,
  pin: string,
): Promise<PoolSignedResult> {
  return poolCall("pool_approve_deposit", { wallet, digest, pin });
}

export function poolSubmitDeposit(
  wallet: string,
  hash: string,
  retry = false,
): Promise<Record<string, unknown>> {
  return poolCall("pool_submit_deposit", { wallet, hash, retry });
}

export function poolNoteStatus(
  wallet: string,
  txHash: string,
  pin: string | null,
  commitment?: string | null,
): Promise<PoolNoteStatusResult> {
  return poolCall("pool_note_status", {
    wallet,
    txHash,
    commitment: commitment?.trim() ? commitment.trim() : null,
    pin,
  });
}

export function poolPrepareDirectWithdraw(
  wallet: string,
  txHash: string,
  amountWei: string,
  pin: string | null,
  commitment?: string | null,
): Promise<PoolDirectWithdrawReview> {
  return poolCall("pool_prepare_direct_withdraw", {
    wallet,
    txHash,
    commitment: commitment?.trim() ? commitment.trim() : null,
    amountWei,
    pin,
  });
}

export function poolApproveDirectWithdraw(
  wallet: string,
  digest: string,
  pin: string,
): Promise<PoolSignedResult> {
  return poolCall("pool_approve_direct_withdraw", { wallet, digest, pin });
}

export function poolSubmitDirectWithdraw(
  wallet: string,
  hash: string,
  retry = false,
): Promise<Record<string, unknown>> {
  return poolCall("pool_submit_direct_withdraw", { wallet, hash, retry });
}

export function poolScan(
  wallet: string,
  pin: string | null,
  fromBlock: number,
  toBlock: number,
): Promise<PoolScanResult> {
  return poolCall("pool_scan", { wallet, pin, fromBlock, toBlock });
}

export function poolPrepareRagequit(
  wallet: string,
  txHash: string,
  pin: string | null,
  commitment?: string | null,
): Promise<PoolRagequitReview> {
  return poolCall("pool_prepare_ragequit", {
    wallet,
    txHash,
    commitment: commitment?.trim() ? commitment.trim() : null,
    pin,
  });
}

export function poolApproveRagequit(
  wallet: string,
  digest: string,
  pin: string,
): Promise<PoolSignedResult> {
  return poolCall("pool_approve_ragequit", { wallet, digest, pin });
}

export function poolSubmitRagequit(
  wallet: string,
  hash: string,
  retry = false,
): Promise<Record<string, unknown>> {
  return poolCall("pool_submit_ragequit", { wallet, hash, retry });
}

export function poolReconcile(wallet: string): Promise<PoolReconcileResult> {
  return poolCall("pool_reconcile", { wallet });
}

export function poolDiscard(wallet: string, hash: string): Promise<Record<string, unknown>> {
  return poolCall("pool_discard", { wallet, hash });
}

export function poolPending(wallet: string): Promise<PoolPendingRecord> {
  return checkedCall("pool_pending", { wallet }, isPendingRecord);
}

/** Submits (or with `retry` re-sends) the saved pool transaction; Rust reads its kind from the bytes. */
export function poolSubmit(wallet: string, hash: string, retry = false): Promise<Record<string, unknown>> {
  return poolCall("pool_submit", { wallet, hash, retry });
}

/** The wallet's pool notes; `pin` starts a five-minute session, else a live one is used. */
export function poolNotes(wallet: string, pin: string | null = null): Promise<PoolNotesResult> {
  return checkedCall("pool_notes", { wallet, pin }, isNotesResult);
}

function isUnlock(v: unknown): v is { owner: string; expiresAtMs: number } {
  return isRecord(v) && typeof v.owner === "string" && typeof v.expiresAtMs === "number";
}

export function poolPrepareFunding(wallet: string, from: string): Promise<PoolFundingReview> {
  return poolCall("pool_prepare_funding", { wallet, from });
}

export function poolApproveFunding(wallet: string, digest: string, pin: string): Promise<PoolSignedResult> {
  return poolCall("pool_approve_funding", { wallet, digest, pin });
}

/** Unlocks Privacy Pools for five minutes. Local only (PIN → keys), so it returns at once. */
export function poolUnlock(wallet: string, pin: string): Promise<{ owner: string; expiresAtMs: number }> {
  return checkedCall("pool_unlock", { wallet, pin }, isUnlock);
}

export async function poolSessionExpiry(wallet: string): Promise<number | null> {
  return (await checkedCall("pool_session", { wallet }, isSession)).expiresAtMs;
}

export function poolLock(wallet: string): Promise<Record<string, unknown>> {
  return poolCall("pool_lock", { wallet });
}
