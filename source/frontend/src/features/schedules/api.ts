/**
 * Scheduled payments, from the app's encrypted database through the Rust commands in
 * src-tauri/src/commands/schedules.rs. The only file in this feature that calls native() or call().
 *
 * The webview never signs a scheduled payment: `create_schedule` authorizes a limited signing key
 * once with the PIN typed in the review dialog, and the native scheduler (scheduler.rs) pays each
 * occurrence when it's due. Every reply is checked here before the UI trusts it.
 */
import { call, native, reviewBatch, reviewSchedule, type SendPreview, type SigningReview } from "@/lib/backend";
import { isRecurrence as isValidRecurrence } from "@paws/core/schedule/recurrence";
import type { CreateScheduleInput, Recurrence } from "./input";

/** A schedule as the webview sees it (ScheduleView in backend/src/platform/bindings.ts; only what the UI uses). */
export interface ScheduleView {
  id: string;
  label: string | null;
  /** The wallet the schedule was created for (the form's `wallet`); the lists are filtered by it. */
  wallet: string;
  /** The account the schedule was created from; null for schedules made before it was stored (whole wallet). */
  owner: string | null;
  account: string;
  recipient: string;
  amountWei: string;
  recurrence: Recurrence;
  /** active | paused | blocked | completed | cancelled */
  status: string;
  statusReason: string | null;
  nextRunAt: number | null;
  authorization: { maxPayments: number | null; paymentsUsed: number };
}

/** One payment of a schedule (OccurrenceView). */
export interface OccurrenceView {
  id: string;
  scheduleId: string;
  scheduledFor: number;
  /** queued | executing | submitted | confirmed | failed | missed | skipped | dismissed | needs_review */
  status: string;
  reason: string | null;
  txHash: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const optStr = (v: unknown): string | null => (isStr(v) ? v : null);
const optNum = (v: unknown): number | null => (isNum(v) ? v : null);
const isRecurrence = (v: unknown): v is Recurrence => isStr(v) && isValidRecurrence(v);

function toSchedule(v: unknown): ScheduleView {
  if (!isObj(v) || !isStr(v.id) || !isStr(v.wallet) || !isStr(v.account) || !isStr(v.recipient) || !isStr(v.amountWei) || !/^\d+$/.test(v.amountWei) || !isRecurrence(v.recurrence) || !isStr(v.status) || !isObj(v.authorization)) {
    throw new Error("The app returned a schedule it couldn't read.");
  }
  const a = v.authorization;
  return {
    id: v.id,
    label: optStr(v.label),
    wallet: v.wallet,
    owner: optStr(v.owner),
    account: v.account,
    recipient: v.recipient,
    amountWei: v.amountWei,
    recurrence: v.recurrence,
    status: v.status,
    statusReason: optStr(v.statusReason),
    nextRunAt: optNum(v.nextRunAt),
    authorization: { maxPayments: optNum(a.maxPayments), paymentsUsed: optNum(a.paymentsUsed) ?? 0 },
  };
}

function toOccurrence(v: unknown): OccurrenceView {
  if (!isObj(v) || !isStr(v.id) || !isStr(v.scheduleId) || !isNum(v.scheduledFor) || !isStr(v.status)) {
    throw new Error("The app returned a payment it couldn't read.");
  }
  return { id: v.id, scheduleId: v.scheduleId, scheduledFor: v.scheduledFor, status: v.status, reason: optStr(v.reason), txHash: optStr(v.txHash) };
}

const many = <T>(v: unknown, one: (x: unknown) => T): T[] => {
  if (!Array.isArray(v)) throw new Error("The app returned an unexpected list.");
  return v.map(one);
};

/** Every schedule on this computer, all accounts. Needs local data unlocked. */
export const listSchedules = async () => many(await native<unknown>("list_schedules"), toSchedule);

/** A schedule's payments, newest first. */
export const listOccurrences = async (scheduleId: string) => many(await native<unknown>("list_occurrences", { scheduleId }), toOccurrence);

export const pauseSchedule = async (id: string) => toSchedule(await native<unknown>("pause_schedule", { id }));
/** Resumes a paused schedule; Rust checks the wallet's PIN (SG-09). */
export const resumeSchedule = async (id: string, pin: string) => toSchedule(await native<unknown>("resume_schedule", { id, pin }));
/** Stops every future payment and deletes the signing key. A payment already sent isn't undone. */
export const cancelSchedule = async (id: string) => toSchedule(await native<unknown>("cancel_schedule", { id }));
/** Revokes the schedule's on-chain authorization and stops future runs. */
export const revokeScheduleAuthorization = async (id: string) => toSchedule(await native<unknown>("revoke_schedule_authorization", { id }));

/**
 * Today's fee for one such payment, for the review and the fee cap. Uses send.prepare (balance,
 * nonce, gas, simulation); nothing is signed and the prepared send is never used. The wallet must
 * be unlocked in the bridge (else the error says "… is locked").
 */
export const estimatePayment = (wallet: string, from: string, to: string, amount: string) =>
  call<SendPreview>("send.prepare", { wallet, from, to: to.trim(), amount: amount.trim() });

/** Reviews the schedule grants with Rust before opening the PIN dialog; returns its digest & details. */
export const reviewNewSchedule = (input: CreateScheduleInput): Promise<SigningReview> => reviewSchedule(input);

/** Creates the schedule and authorizes its limited signing key with the reviewed digest and PIN. */
/** `document`: the schedule pays an attached invoice; Rust refuses it unless the recipient is that invoice's payee. */
export const createSchedule = async (input: CreateScheduleInput, digest: string, pin: string, document?: { sessionId: string; docKey: string }) =>
  toSchedule(await native<unknown>("create_schedule", { input, digest, pin, document: document ?? null }));

export interface PreparedGrantRevocation {
  id: string;
  expiresAt: number;
  grants: number;
  review: SigningReview;
}

/**
 * TODO: Fetch and display current on-chain / local grant revocation status per schedule:
 * - `active`: Grant usable
 * - `disabling`: Revocation requested
 * - `disabled`: On-chain revocation confirmed
 * - `failed`: Revocation failed
 */

/** Prepares and reviews the on-chain DelegationManager.disableDelegation transaction for a cancelled schedule. */
export async function prepareGrantRevocation(walletId: string, scheduleId: string): Promise<PreparedGrantRevocation> {
  const plan = await call<{ id: string; expiresAt: number; grants?: number }>("grants.revoke", { wallet: walletId, schedule: scheduleId });
  const review = await reviewBatch(walletId, plan.id, null);
  return { id: plan.id, expiresAt: plan.expiresAt, grants: plan.grants ?? 0, review };
}

/** Signs (with PIN) and broadcasts the prepared on-chain grant revocation transaction. */
export async function executeGrantRevocation(
  walletId: string,
  revocation: PreparedGrantRevocation,
  pin: string,
  onStep: (s: string) => void,
): Promise<{ status: string; detail?: string }> {
  onStep("Checking your PIN and signing revocation…");
  await call("batch.sign", { id: revocation.id, wallet: walletId, digest: revocation.review.digest, pin });
  onStep("Sending on-chain revocation…");
  return call<{ status: string; detail?: string }>("batch.broadcast", { id: revocation.id });
}

export interface PreparedFreeze {
  id: string;
  expiresAt: number;
  review: SigningReview;
}

/** Prepares and reviews the on-chain NonceEnforcer.incrementNonce transaction (`grants.freeze`) to freeze every schedule. */
export async function prepareFreezeAll(walletId: string): Promise<PreparedFreeze> {
  const plan = await call<{ id: string; expiresAt: number }>("grants.freeze", { wallet: walletId });
  const review = await reviewBatch(walletId, plan.id, null);
  return { id: plan.id, expiresAt: plan.expiresAt, review };
}

/** Signs (with PIN) and broadcasts the prepared `grants.freeze` transaction. */
export async function executeFreezeAll(
  walletId: string,
  freeze: PreparedFreeze,
  pin: string,
  onStep: (s: string) => void,
): Promise<{ status: string; detail?: string }> {
  onStep("Checking your PIN and signing freeze…");
  await call("batch.sign", { id: freeze.id, wallet: walletId, digest: freeze.review.digest, pin });
  onStep("Sending on-chain freeze…");
  return call<{ status: string; detail?: string }>("batch.broadcast", { id: freeze.id });
}

export interface AgentAccountStatus {
  address: string;
  enabled: boolean;
  status: "delegated" | "plain" | "code";
  delegate?: string;
  balanceWei: string;
}

/** Fetches the wallet's Agent Account address, EIP-7702 delegation status, and Sepolia ETH balance. */
export const getAgentStatus = (walletId: string) => call<AgentAccountStatus>("wallet.agentStatus", { wallet: walletId });
