import { invoke } from "@tauri-apps/api/core";
import { onBackendEvent } from "./backendEvents";
import type { LlmStatus } from "@paws/core/schemas/harness";
import type { KeyedProvider } from "@/store/webSearchStore";

/** Expected values for Rust's "You asked" clear-signing comparison (`bindings.ts` `ReviewExpectation`). */
export interface ExpectedField {
  value: string;
  source?: string | null;
}

export interface ReviewExpectation {
  requestText?: string | null;
  recipient?: ExpectedField | null;
  amount?: ExpectedField | null;
  token?: ExpectedField | null;
  tokenOut?: ExpectedField | null;
  quotedOut?: string | null;
  expectedSpender?: ExpectedField | null;
}

/** Mirrored from Rust `signing::review::model::SigningReview` in `backend/src/platform/bindings.ts`. */
export interface SigningReview {
  digest: string;
  kind: "send" | "swap_approve" | "swap" | "batch" | "schedule_grant";
  level: "routine" | "permission" | "blocked";
  levelLabel: string;
  osPrompt: string;
  sentence: { templateId: string; args: Record<string, string | undefined>; text: string };
  youAsked?: {
    requestText?: string | null;
    matches: {
      field: string;
      status: "matched" | "mismatch";
      expected: string;
      decoded: string;
      callerSource?: string | null;
      verifiedByWallet: boolean;
      summary: string;
    }[];
    allMatched: boolean;
  } | null;
  limits?: { title: string; items: string[]; footer?: string | null } | null;
  effects: { asset: string; delta: string; direction: "out" | "in" | "neutral"; certainty: "exact" | "guaranteed_minimum" | "quoted"; note: string }[];
  context: {
    counterparties: {
      address: string;
      kind: "self_account" | "saved_contact" | "new_address" | "contract";
      contactName?: string | null;
      contactOriginNote?: string | null;
      /** Set only from the wallet's own ENS lookup (Rust), never from what a caller claims. */
      ensName?: string | null;
      historyCount: number;
      lastTxAtMs?: number | null;
      summary: string;
    }[];
    notes: string[];
  };
  details: {
    title: string;
    intent: string;
    contract?: { address: string; name: string; descriptorId?: string | null; descriptorSha256?: string | null; unknown: boolean } | null;
    fields: { label: string; value: string; path: string; format: string; sourceNote?: string | null; flagged: boolean }[];
    rawCalldataHex?: string | null;
  };
  scheduleDatesMs: (number | null)[];
  payments: { address: string; amount: string; token: string }[];
  warnings: string[];
  blockReasons: string[];
  from: string;
  to?: string | null;
  chainId: number;
  maxFeeWei: string;
  maxFeeEth: string;
  expiresAtMs: number | null;
  signable: boolean;
}

/** Calls a method on the Node backend (backend/server/bridge.ts) through the Tauri `backend_call` command. */
export async function call<T>(method: string, params: object = {}): Promise<T> {
  return JSON.parse(await native<string>("backend_call", { method, params: JSON.stringify(params) })) as T;
}

/** Calls a native Tauri command; errors become Error(message). */
export async function native<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    const msg = typeof e === "object" && e !== null && "message" in e ? String((e as { message: unknown }).message) : String(e);
    throw new Error(msg);
  }
}

export interface Status {
  mode: string;
  chainId: string | null; // "eip155:11155111"; null if the RPC is unreachable
  modes: string[];
  rpcUrl: string;
  paused: boolean;
  explorer: string;
  maxSlippageBps: number;
  maxTxUsd: number;
  tokens: string[];
  venues: string[];
}

export interface WalletEntry {
  name: string;
  unlocked: boolean;
}

export interface Account {
  index: number;
  name: string;
  address: string;
}

export interface WalletView {
  name: string;
  /** "privateKey": imported from a private key, so exactly one account and no recovery phrase */
  kind: "mnemonic" | "privateKey";
  accounts: Account[];
  agent?: string | null;
}

export interface Route {
  name: string;
  pathSymbols: string[];
  amountOut: string;
  feePct: number;
  estimatedGas: number;
  estimatedGasUsd?: number;
  diffVsBestPct: number;
}

export interface Quote {
  tokenIn: { symbol: string };
  tokenOut: { symbol: string };
  amountIn: string;
  amountOut: string;
  minimumAmountOut: string;
  minimumAmountOutRaw?: string;
  slippageBps: number;
  price: string;
  priceImpactPct: number | null;
  best: Route;
  routes: Route[];
  savingsVsWorstPct: number;
  allowance: { balance: string; hasSufficientBalance: boolean; needsApproval: boolean } | null;
}

export interface Prepared {
  id: string;
  execution?: "atomic";
  from: string;
  quote: Quote;
  valueUsd: number;
  needsApproval: boolean;
  approve: { to: string; amountRaw: string; spender: string } | null;
  swap: { to: string; value: string };
  simulated: boolean;
  simulationError: string | null;
  /** Unix ms; sign before this or prepare again. */
  expiresAt: number;
}

export interface SignedStep {
  step: "approve" | "swap";
  hash: string;
  chainId: string;
  nonce: string;
  from: string;
}

export interface BroadcastResult {
  step: "approve" | "swap";
  hash: string;
  status: "success" | "reverted" | "pending" | "unknown";
  blockNumber: string | null;
  blockHash: string | null;
  error?: string;
  explorerUrl?: string;
}

/** send.prepare: a native ETH transfer built, checked and simulated in Node. Nothing is signed yet. Amounts are exact decimal strings. */
export interface SendPreview {
  id: string;
  chainId: string;
  from: string;
  to: string;
  amount: string; // ETH
  amountWei: string;
  balance: string; // ETH, at blockNumber
  blockNumber: string;
  nonce: number;
  gas: string;
  gasEstimate: string;
  baseFeeGwei: string;
  priorityFeeGwei: string;
  maxFeePerGasGwei: string;
  tipSource: string;
  estimatedFee: string; // ETH
  maxFee: string; // ETH
  maxTotal: string; // ETH: amount + maximum fee
  approvalId: string; // hash of the unsigned transaction Rust will sign
  warnings: string[];
  expiresAt: number; // ms; sign before this or prepare again
}

/** send.sign: signed and verified, not broadcast yet. */
export interface SendSigned {
  hash: string;
  chainId: string;
  nonce: string;
  from: string;
  gift?: {
    digest: string;
    address: string;
    index: number;
    protected: boolean;
  };
}

/** batch.prepare: a multi-recipient batch payment simulated in Node. */
export interface BatchPreview {
  id: string;
  from: string;
  kind: "plain" | "upgrade" | "revoke";
  expiresAt: number;
  nonce: number;
  feeReserveWei: string;
  payments: Array<{ to: string; asset: string; amount: string; how: string }>;
  totals: Record<string, string>;
  publicRecipients: string[];
}

/** batch.sign: signed and verified, not broadcast yet. */
export interface BatchSigned {
  hash: string;
  from: string;
  nonce: number;
  chainId: string;
  kind: string;
}

/** send.broadcast: "accepted" means pending in a mempool, not confirmed. */
export interface SendBroadcast {
  status: "accepted" | "already-known" | "rejected" | "unknown";
  hash: string;
  detail: string;
  error?: string;
  rpcHash?: string;
  explorerUrl: string;
}

/** send.status: what the chain says about a sent transaction. */
export interface SendStatus {
  outcome: "unknown" | "pending" | "included" | "confirmed" | "reverted" | "replaced" | "dropped";
  confirmations: number;
  required: number;
  blockNumber: string | null;
  blockHash: string | null;
  warnings: string[];
  receipt: { gasUsed: string; effectiveGasPriceGwei: string; fee: string } | null;
  /**
   * Set when a transaction this app broadcast is gone (replaced or dropped): the mined transaction that used its
   * nonce. same = a speed-up (same recipient, value, data); other = a cancel or another payment; unmined = its nonce is
   * still free; unknown = not identifiable (chain/replacement.ts).
   */
  replacement?: { kind: "same" | "other"; hash: string } | { kind: "unmined" | "unknown" };
}

/** A row of tracked_transactions (local encrypted storage). */
export interface TrackedTransaction {
  chainId: string;
  txHash: string;
  accountAddress: string;
  nonce: string;
  status: "unknown" | "pending" | "included" | "finalized" | "dropped" | "replaced";
  blockNumber: string | null;
  blockHash: string | null;
  receiptStatus: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Writes what the chain said about a transaction into tracked_transactions. */
export async function recordState(chainId: string, r: Pick<BroadcastResult, "hash" | "status" | "blockNumber" | "blockHash">): Promise<void> {
  if (r.status === "pending") return; // already saved as pending
  const included = r.status === "success" || r.status === "reverted";
  await native("update_tracked_transaction", {
    chainId,
    txHash: r.hash,
    status: included ? "included" : "unknown",
    blockNumber: included ? r.blockNumber : null,
    blockHash: included ? r.blockHash : null,
    receiptStatus: included ? (r.status === "success" ? 1 : 0) : null,
  });
}

export interface LocalModelInfo {
  id: string;
  name: string;
  sizeGb: number;
  cpu: string;
  gpu: string;
  bestFor: string;
  fit: string;
  downloaded: boolean;
}

export interface ModelDownloadEvent {
  id: string;
  progress: number;
  downloadedBytes?: number;
  totalBytes?: number;
}

export interface SystemSpecs {
  cpu: string;
  memory: string;
  gpu: string;
}

export async function listLocalModels(): Promise<LocalModelInfo[]> {
  return call<LocalModelInfo[]>("models.list");
}

export async function getSystemSpecs(): Promise<SystemSpecs> {
  return call<SystemSpecs>("models.systemInfo");
}

export async function downloadLocalModel(id: string): Promise<{ ok: boolean; id: string; cancelled?: boolean }> {
  return call<{ ok: boolean; id: string; cancelled?: boolean }>("models.download", { id });
}

export async function cancelLocalModelDownload(id: string): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("models.cancelDownload", { id });
}

export async function selectLocalModel(id: string | null): Promise<{ ok: boolean; activeLocalModel: string | null }> {
  return call<{ ok: boolean; activeLocalModel: string | null }>("models.select", { id });
}

export async function deleteLocalModel(id: string): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("models.delete", { id });
}

export function onModelDownload(handler: (event: ModelDownloadEvent) => void): () => void {
  return onBackendEvent("model-download", (data) => {
    if (data && typeof data === "object" && "id" in data && "progress" in data) {
      handler(data as ModelDownloadEvent);
    }
  });
}

export interface LlmStatusView {
  tor: "ready" | "starting" | "failed";
  node: { configured: boolean; connection: "closed" | "opening" | "open"; detail?: string; hold?: LlmStatus["node"]["hold"] };
  openRouterKeyConfigured?: boolean;
  nearKeyConfigured?: boolean;
  /** The service of the web search key from Settings, or null. */
  webSearchKey?: KeyedProvider | null;
  fallback?: LlmStatus["fallback"];
}

export function getLlmStatus(): Promise<LlmStatusView> {
  return call<LlmStatusView>("llm.status");
}

/** Pay and open the PAWS node's connection now (Rust pays it with the note first): at unlock, while the user types,
 *  or to renew one near the node's age limit (the sidecar asked: backend://llm-renew). */
export function prepareLlm(why: "unlock" | "typing" | "renew"): Promise<LlmStatusView> {
  return call<LlmStatusView>("llm.prepare", { typing: why === "typing", renew: why === "renew" });
}

/** The user's own NEAR AI key, the first fallback after the zkAPI note (sidecar memory only; "" clears it). */

export function setNearKey(key: string): Promise<{ ok: boolean; nearKeyConfigured: boolean }> {
  return call<{ ok: boolean; nearKeyConfigured: boolean }>("llm.setNearKey", { key });
}

export function setOpenRouterKey(key: string): Promise<{ ok: boolean; openRouterKeyConfigured: boolean }> {
  return call<{ ok: boolean; openRouterKeyConfigured: boolean }>("llm.setOpenRouterKey", { key });
}

/** The web search key from Settings and its service (saved in the encrypted profile; "" clears it). */
export function setWebSearchKey(provider: KeyedProvider, key: string): Promise<{ ok: boolean; webSearchKey: KeyedProvider | null }> {
  return call<{ ok: boolean; webSearchKey: KeyedProvider | null }>("web.setSearchKey", { provider, key });
}

export function getLightClientEnabled(): Promise<{ enabled: boolean }> {
  return call<{ enabled: boolean }>("privacy.lightClient");
}

export function setLightClientEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
  return call<{ enabled: boolean }>("privacy.lightClient", { enabled });
}

export function reviewSend(wallet: string, id: string, expected: ReviewExpectation | null = null): Promise<SigningReview> {
  return native<SigningReview>("review_send", { wallet, id, expected });
}

export function reviewSwapStep(
  wallet: string,
  id: string,
  step: "approve" | "swap",
  expected: ReviewExpectation | null = null,
): Promise<SigningReview> {
  return native<SigningReview>("review_swap_step", { wallet, id, step, expected });
}

export function reviewBatch(wallet: string, id: string, expected: ReviewExpectation | null = null): Promise<SigningReview> {
  return native<SigningReview>("review_batch", { wallet, id, expected });
}

export function reviewSchedule(input: object, expected: ReviewExpectation | null = null): Promise<SigningReview> {
  return native<SigningReview>("review_schedule", { input, expected });
}

/** Mirrored from Rust `commands::gift` / `storage::gifts` in `backend/src/platform/bindings.ts`. */
export interface GiftShared {
  address: string;
  protected: boolean;
  clearsInSeconds: number;
}

/**
 * One sent gift. `status`: reserved | funding_pending | funded | funding_failed | broadcast_unknown | claimed |
 * taken_back | unknown (goal 261202-gift-reliability). `amountWei` and `protected` are null when unknown (a reserved
 * index, or a gift rebuilt by restore recovery, `recovered`).
 */
export interface GiftView {
  index: number;
  address: string;
  amountWei: string | null;
  protected: boolean | null;
  fundTxHash?: string | null;
  status: string;
  createdAt: number | null;
  expiresAt: number | null;
  recovered?: boolean;
}

/** What `gift_recover` found: new gifts start at `highWater` or later; `rebuilt` gifts were found on chain. */
export interface GiftRecovered {
  highWater: number;
  rebuilt: number;
  nextAddress: string;
}

export interface ClaimedGiftView {
  address: string;
  toAddress: string;
  amountWei: string;
  protected: boolean;
  claimTxHash: string;
  claimedAt: number | null;
}

export interface ClaimOpened {
  claimId: string;
  needsCode: boolean;
}

export interface ClaimView {
  address: string;
  balanceWei: string;
  empty: boolean;
  ownGift: boolean;
  resolvedStatus?: string | null;
}

export interface ClaimDone {
  hash: string;
  status: string;
}
