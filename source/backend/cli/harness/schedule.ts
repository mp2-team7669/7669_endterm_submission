// @pipeline scheduler
/**
 * `pnpm harness schedule`: scheduled ETH payments from the terminal, on the app's own scheduler.
 *
 * Nothing here schedules, claims, signs or broadcasts. Every step is the desktop app's Rust code,
 * reached through the existing `paws-storage` helper (frontend/src-tauri/src/storage_cli.rs):
 *   create   validate + first instant (schedule.preview), then create_with: delegated signing is
 *            authorized ONCE with a PIN typed now (schedule.create)
 *   run      the app's scheduler loop, hosted by the helper (scheduler.start / .status / .stop)
 *   list / show / cancel   the app's storage views and cancellation rule
 * Secrets (device password, PIN) are typed at hidden prompts and go only over the helper's pipe.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { formatUnits } from "../../src/chain/balances";
import { SEPOLIA } from "../../src/chain/config";
import type {
  CreateScheduleInput_Deserialize as CreateScheduleInput,
  OccurrenceView_Serialize as OccurrenceView,
  SchedulerStatus_Serialize as SchedulerStatusView,
  ScheduleView_Serialize as ScheduleView,
} from "../../src/platform/bindings";
import type { Recurrence } from "../../src/schedule/recurrence";
import type { SecurityConfig } from "../../src/security/switches";
import { checkTransferPolicy } from "../../src/tx/policy";
import { parseUnits } from "../../src/tx/units";
import { REPO_ROOT } from "../paws/context";
import { approveWithPin, Declined, pickAccount, unlockWallet } from "./actions";
import type { PreparedBatchView } from "./manual";
import { EXIT, need, UsageError, type Args } from "./args";
import { clean, printSigningReview, printTable } from "./render";
import type { SigningReview_Serialize as SigningReview } from "../../src/platform/bindings";
import { Sidecar, waitForTor } from "./sidecar";
import { LocalData, profilesDir, unlockLocalData } from "./storage";
import { assertInteractive, Terminal } from "./terminal";

export type { CreateScheduleInput, OccurrenceView, ScheduleView, SchedulerStatusView };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The app's longest authorization (commands/schedules.rs MAX_VALIDITY_MS). */
const MAX_VALIDITY = 366 * DAY;
/** How often `run` reads the scheduler's state (and refreshes the heartbeat). */
const POLL_MS = 5_000;
/** A heartbeat older than this means the `run` process is gone or stuck. */
export const HEARTBEAT_STALE_MS = 30_000;
export const HEARTBEAT_FILE = join(REPO_ROOT, ".paws-local", "scheduler-status.json");

export const SCHEDULE_HELP = `pnpm harness schedule: scheduled ETH payments (Sepolia), run by the app's own scheduler

  schedule create --wallet <w> --to 0x.. --amount <ETH> (--in 10m | --at "YYYY-MM-DD HH:MM")
                  [--every once|daily|weekly|monthly] [--times N | --valid-days N] [--account N|0x..]
                  [--grace 10m] [--fee-cap <ETH>] [--label text]
      Shows the full payment and asks for your PIN, which authorizes
      AUTOMATIC payments: each one is signed and broadcast without asking again when it is due.
  schedule list                 Your schedules (device password)
  schedule show <id>            One schedule, its payments, attempts and failure reasons
  schedule cancel <id>          Stop future payments and revoke the schedule's unused grants on chain: one PIN
                                for both. A payment already broadcast can't be cancelled.
  schedule revoke <id>          Revoke a cancelled schedule's unused grants on chain (PIN), if cancel skipped it
  schedule fund --wallet <w>    Top up the session key's gas for scheduled payments (PIN), if create skipped it
  schedule freeze --wallet <w>  Emergency: freeze EVERY scheduled payment of the wallet on chain (PIN)
  schedule run                  The scheduler, in this terminal, until Ctrl+C. Payments run only while it
                                (or the PAWS app) is running with local data unlocked.
  schedule status               Is a scheduler running here, and what is due or failed

  Times are in this computer's time zone. One process at a time can open local data: close the PAWS app
  (or stop \`schedule run\`) before list / show / cancel / create.`;

// ---- input ------------------------------------------------------------------------------------------

const RECURRENCES: readonly Recurrence[] = ["once", "daily", "weekly", "monthly"];
/** Shortest period: the grace window must be shorter (the app's rule). */
const PERIOD_MIN: Record<Recurrence, number | null> = { once: null, daily: DAY, weekly: 7 * DAY, monthly: 28 * DAY };
/** Longest period: bounds when the Nth payment can fall. */
const PERIOD_MAX: Record<Recurrence, number> = { once: 0, daily: DAY, weekly: 7 * DAY, monthly: 31 * DAY };

/** A 0x address, checksummed (EIP-55). A mixed-case address whose checksum is wrong is a typo: refused. */
export function parseRecipient(raw: string): string {
  if (!isAddress(raw, { strict: false })) throw new UsageError("--to must be a 0x address (40 hex characters)");
  if (!isAddress(raw, { strict: true })) {
    throw new UsageError("--to has a wrong checksum (mixed upper/lower case that doesn't match): check it for a typo");
  }
  const to = getAddress(raw);
  if (/^0x0{40}$/i.test(to)) throw new UsageError("--to is the zero address: the ETH would be burned");
  return to;
}

export function parseAmountWei(raw: string, flag = "--amount"): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(raw.trim())) throw new UsageError(`${flag} is ETH as a positive decimal number, e.g. 0.001`);
  const wei = parseUnits(raw.trim(), 18);
  if (wei <= 0n) throw new UsageError(`${flag} must be more than zero`);
  return wei;
}

/** "10m", "2h", "1d" -> milliseconds. */
export function parseDuration(raw: string, flag: string): number {
  const m = /^(\d{1,5})(m|h|d)$/.exec(raw.trim());
  if (!m) throw new UsageError(`${flag} is a duration like 10m, 2h or 1d`);
  const ms = Number(m[1]) * (m[2] === "m" ? MINUTE : m[2] === "h" ? HOUR : DAY);
  if (ms <= 0) throw new UsageError(`${flag} must be more than zero`);
  return ms;
}

export function parseRecurrence(raw: string | undefined): Recurrence {
  const r = RECURRENCES.find((x) => x === (raw ?? "once").toLowerCase());
  if (!r) throw new UsageError("--every is once, daily, weekly or monthly");
  return r;
}

/** "YYYY-MM-DDTHH:MM" for `when`, as a wall clock in `timeZone`. */
export function localWallClock(when: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(when)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/**
 * The first payment's local start. `--in`: now + duration, rounded UP to the next whole minute (the
 * scheduler's start is minute-precise), so it is never earlier than asked. `--at`: as typed.
 * A start that isn't in the future is refused here; the app's code checks again with the exact instant.
 */
export function parseStart(at: string | undefined, inn: string | undefined, now: Date, timeZone: string): { startLocal: string; approx: number } {
  if (at !== undefined && inn !== undefined) throw new UsageError('give exactly one of --in 10m or --at "YYYY-MM-DD HH:MM"');
  if (inn !== undefined) {
    const target = Math.ceil((now.getTime() + parseDuration(inn, "--in")) / MINUTE) * MINUTE;
    return { startLocal: localWallClock(new Date(target), timeZone), approx: target };
  }
  if (at === undefined) throw new UsageError('give exactly one of --in 10m or --at "YYYY-MM-DD HH:MM"');
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/.exec(at.trim());
  if (!m) throw new UsageError('--at is a local time like "2026-12-01 09:00"');
  const startLocal = `${m[1]}T${m[2]}`;
  if (startLocal <= localWallClock(now, timeZone)) throw new UsageError("--at must be in the future");
  // Rough instant (local time) for the expiry only; the exact one comes from the app's code (preview).
  return { startLocal, approx: Date.parse(`${startLocal}:00`) };
}

export interface ScheduleRequest {
  wallet: string;
  account: string;
  recipient: string;
  amountWei: bigint;
  recurrence: Recurrence;
  startLocal: string;
  /** Rough first instant (ms), for the expiry. */
  approx: number;
  timezone: string;
  graceMs: number;
  times: number | null;
  feeCapWei: bigint;
  validDays: number | null;
  label: string | null;
  now: number;
}

/**
 * Gas one scheduled payment can use: it redeems an on-chain grant, measured at up to 349,397 gas on
 * Sepolia's DelegationManager (research/scopes/21-lane-b-plan.md), not a 21,000-gas transfer.
 * The same numbers as the app (frontend/src/features/schedules/input.ts). The wallet core refuses a
 * fee cap above 0.02 ETH whatever is computed here (commands/schedules.rs MAX_FEE_CAP_WEI).
 */
export const REDEMPTION_GAS = 350_000n;
/** Room for fees to rise before a payment is due. */
export const FEE_HEADROOM = 3n;

/** One payment's fees today from a plain send's preview (gas limit, worst-case and estimated fee, wei). */
export function redemptionFees(gas: bigint, maxFee: bigint, estimatedFee: bigint): { estimatedFeeWei: bigint; maxFeeWei: bigint; feeCapWei: bigint } {
  if (gas <= 0n || maxFee <= 0n) throw new Error("the fee preview has no gas");
  const maxFeeWei = (maxFee / gas) * REDEMPTION_GAS;
  return { estimatedFeeWei: (estimatedFee * REDEMPTION_GAS) / gas, maxFeeWei, feeCapWei: maxFeeWei * FEE_HEADROOM };
}

/**
 * Limits are exact, never looser than asked: each payment at most the amount; a one-time schedule is
 * one payment; with --times the total is amount x times. The authorization (the signing key) ends an
 * hour after the last payment's grace window (one-time, --times), or --valid-days (default 30) after
 * the first payment; at most 366 days from now.
 */
export function buildInput(r: ScheduleRequest): CreateScheduleInput {
  const period = (PERIOD_MIN as Record<string, number | null>)[r.recurrence] ?? null;
  if (period !== null && r.graceMs >= period) throw new UsageError(`--grace must be shorter than one ${r.recurrence} period`);
  if (period === null && r.graceMs > 7 * DAY) throw new UsageError("--grace for a one-time payment is at most 7d");
  if (r.graceMs < MINUTE) throw new UsageError("--grace is at least 1m");
  if (r.times !== null && r.validDays !== null) throw new UsageError("give --times or --valid-days, not both");
  const payments = r.recurrence === "once" ? 1 : r.times;
  const maxPeriod = (PERIOD_MAX as Record<string, number>)[r.recurrence] ?? 0;
  const validUntil =
    payments !== null
      ? r.approx + (payments - 1) * maxPeriod + r.graceMs + HOUR
      : r.approx + (r.validDays ?? 30) * DAY;
  if (validUntil - r.now > MAX_VALIDITY) {
    throw new UsageError("an authorization lasts at most 366 days: use fewer --times or --valid-days, or an earlier start");
  }
  return {
    wallet: r.wallet,
    account: r.account,
    chainId: SEPOLIA,
    recipient: r.recipient,
    amountWei: r.amountWei.toString(),
    recurrence: r.recurrence,
    startLocal: r.startLocal,
    timezone: r.timezone,
    graceMs: r.graceMs,
    maxAmountWei: r.amountWei.toString(),
    maxTotalWei: payments === null ? null : (r.amountWei * BigInt(payments)).toString(),
    maxPayments: payments,
    feeCapWei: r.feeCapWei.toString(),
    validUntil,
    label: r.label,
  };
}

// ---- what the helper returns -------------------------------------------------------------------------

/** schedule.preview (storage_cli.rs): validated values and the first payment's exact instant. */
interface Preview {
  firstRunAt: number;
  account: string;
  recipient: string;
  amountWei: string;
  maxTotalWei: string | null;
  maxPayments: number | null;
  feeCapWei: string;
  validUntil: number;
  graceMs: number;
  platform: { supported?: boolean; reason?: string } | null;
}

interface StatusReply {
  scheduler: SchedulerStatusView;
  schedules: ScheduleView[] | null;
  occurrences: OccurrenceView[] | null;
}

// ---- display ------------------------------------------------------------------------------------------

const eth = (wei: string | bigint) => `${formatUnits(BigInt(wei), 18)} ETH`;
const time = (ms: number | null | undefined) => (ms == null ? "-" : `${new Date(ms).toLocaleString()} (${new Date(ms).toISOString()})`);
const minutes = (ms: number | null) => `${Math.round((ms ?? 0) / MINUTE)} min`;
/** Addresses are shown checksummed (EIP-55); local data stores them lowercase. */
const addr = (a: string) => (isAddress(a, { strict: false }) ? getAddress(a) : clean(a));
const short = (a: string) => `${addr(a).slice(0, 6)}…${addr(a).slice(-4)}`;

export interface Summary {
  schedules: Record<string, number>;
  /** Occurrences waiting to run now, plus active schedules whose next payment time has passed. */
  due: number;
  failed: number;
  missed: number;
  inFlight: number;
  nextRunAt: number | null;
}

export function summarize(schedules: ScheduleView[], occurrences: OccurrenceView[], now: number): Summary {
  const count = (xs: string[]) => xs.reduce<Record<string, number>>((m, s) => ((m[s] = (m[s] ?? 0) + 1), m), {});
  const active = schedules.filter((s) => s.status === "active");
  // A time already passed is counted in `due` (the scheduler runs it or marks it missed), never shown as next.
  const next = active.map((s) => s.nextRunAt).filter((t): t is number => t !== null && t > now);
  const occ = count(occurrences.map((o) => o.status));
  return {
    schedules: count(schedules.map((s) => s.status)),
    due: (occ.queued ?? 0) + active.filter((s) => s.nextRunAt !== null && s.nextRunAt <= now).length,
    failed: occ.failed ?? 0,
    missed: occ.missed ?? 0,
    inFlight: (occ.executing ?? 0) + (occ.submitted ?? 0),
    nextRunAt: next.length ? Math.min(...next) : null,
  };
}

function printSummary(s: Summary): void {
  printTable("SCHEDULES", [
    ["By status", Object.entries(s.schedules).map(([k, n]) => `${k} ${n}`).join(", ") || "none"],
    ["Due now", String(s.due)],
    ["In flight (executing/submitted)", String(s.inFlight)],
    ["Failed", String(s.failed)],
    ["Missed (need your review)", String(s.missed)],
    ["Next payment", time(s.nextRunAt)],
  ]);
}

function printSchedule(v: ScheduleView): void {
  const a = v.authorization;
  printTable(`SCHEDULE ${v.id}`, [
    ["Label", clean(v.label ?? "-")],
    ["Status", `${v.status}${v.statusReason ? ` (${clean(v.statusReason)})` : ""}`],
    ["Network", v.chainId === SEPOLIA ? "Sepolia (eip155:11155111)" : clean(v.chainId)],
    ["From", `${addr(v.payer ?? v.account)} (${v.payer ? "agent account of " : ""}wallet '${clean(v.wallet)}')`],
    ...(v.payer ? ([["Sent by", `${addr(v.account)} (the wallet's session key)`]] as [string, string][]) : []),
    ["To", addr(v.recipient)],
    ["Each payment", eth(v.amountWei)],
    ["Recurrence", `${v.recurrence} from ${v.startLocal} ${clean(v.timezone)}`],
    ["Next payment", time(v.nextRunAt)],
    ["Grace window", minutes(v.graceMs)],
    ["Payments made", `${a.paymentsUsed}${a.maxPayments ? ` of ${a.maxPayments}` : ""} (${eth(a.amountUsedWei)})`],
    ["Fee cap per payment", eth(a.feeCapWei)],
    ["Authorization", `${a.status}, until ${time(a.validUntil)}${a.credentialsStored ? "" : ", its grants are no longer used"}`],
    ["Last result", clean(v.lastResult ?? "-")],
    ["Created", time(v.createdAt)],
  ]);
}

function printOccurrences(os: OccurrenceView[]): void {
  if (!os.length) {
    console.log("\nNo payments yet (a payment appears here once it is due).");
    return;
  }
  printTable(
    "PAYMENTS (newest first)",
    os.map((o): [string, string] => [
      `#${o.index + 1} ${o.status}`,
      `due ${time(o.scheduledFor)}; attempts ${o.attempts}${o.txHash ? `; tx ${o.txHash}` : ""}${o.reason ? `; ${clean(o.reason)}` : ""}`,
    ]),
  );
}

// ---- heartbeat (status while `run` holds the profile) ------------------------------------------------

const Heartbeat = z.object({
  pid: z.number().int().positive(),
  profilesDir: z.string(),
  startedAt: z.number(),
  heartbeatAt: z.number(),
  /** Ctrl+C was pressed: no new payments, waiting for one in flight. */
  stopping: z.boolean().optional(),
  scheduler: z.object({
    running: z.boolean(),
    platformSupported: z.boolean(),
    platformReason: z.string().nullable(),
    lastTickAt: z.number().nullable(),
    nextWakeAt: z.number().nullable(),
    lastError: z.string().nullable(),
    lanesInFlight: z.number(),
  }),
  summary: z.object({
    schedules: z.record(z.string(), z.number()),
    due: z.number(),
    failed: z.number(),
    missed: z.number(),
    inFlight: z.number(),
    nextRunAt: z.number().nullable(),
  }),
});
export type Heartbeat = z.infer<typeof Heartbeat>;

/**
 * Best effort: a heartbeat that can't be written (e.g. Windows refuses to replace a file another
 * process is reading) is skipped, never allowed to stop the scheduler. Modes apply on Unix only.
 */
export function writeHeartbeat(file: string, h: Heartbeat): boolean {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(h), { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the folder itself is unusable: nothing was left behind
    }
    return false;
  }
}

/** The heartbeat file, or null when missing or not a heartbeat. */
export function readHeartbeat(file: string): Heartbeat | null {
  try {
    const r = Heartbeat.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM"; // alive, owned by another user
  }
}

/** Running only if the heartbeat is this profile's, fresh, and its process is alive. */
export function liveHeartbeat(h: Heartbeat | null, now: number, dir: string, alive: (pid: number) => boolean = processAlive): Heartbeat | null {
  if (!h || h.profilesDir !== dir || now - h.heartbeatAt > HEARTBEAT_STALE_MS || !h.scheduler.running) return null;
  return alive(h.pid) ? h : null;
}

// ---- commands ---------------------------------------------------------------------------------------------

async function withLocalData<T>(f: (data: LocalData, term: Terminal) => Promise<T>): Promise<T> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("this needs an interactive terminal: the device password is typed at a hidden prompt");
  const term = new Terminal();
  let data: LocalData | null = null;
  try {
    data = await unlockLocalData(term);
    return await f(data, term);
  } finally {
    term.close();
    await data?.stop(); // locks local data and releases the profile
  }
}

async function create(args: Args): Promise<number> {
  assertInteractive();
  const wallet = need(args, "--wallet");
  const recipient = parseRecipient(need(args, "--to"));
  const amountWei = parseAmountWei(need(args, "--amount"));
  const recurrence = parseRecurrence(args.v.get("--every"));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const start = parseStart(args.v.get("--at"), args.v.get("--in"), new Date(), timezone);
  const graceMs = parseDuration(args.v.get("--grace") ?? "10m", "--grace");
  const times = args.v.has("--times") ? Number(args.v.get("--times")) : null;
  if (times !== null && (!Number.isInteger(times) || times < 1)) throw new UsageError("--times is a whole number, at least 1");
  if (times !== null && recurrence === "once") throw new UsageError("--times is for recurring payments (--every daily|weekly|monthly)");
  const validDays = args.v.has("--valid-days") ? Number(args.v.get("--valid-days")) : null;
  if (validDays !== null && (!Number.isInteger(validDays) || validDays < 1 || validDays > 366)) throw new UsageError("--valid-days is 1 to 366");
  const feeCapArg = args.v.get("--fee-cap");
  const label = args.v.get("--label") ?? null;

  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  try {
    return await withLocalData(async (data, term) => {
      sc.useWalletCore(data);
      await unlockWallet(data, term, wallet); // to read the sending account and estimate the fee
      const account = await pickAccount(data, wallet, args.v.get("--account"));

      // The always-on transfer policy applies to each scheduled payment, as to any transfer.
      const cfg = await sc.call<SecurityConfig>("security.config");
      const violations = checkTransferPolicy({ to: recipient, value: formatUnits(amountWei, 18), chainId: 11155111, data: "0x" }, cfg.policy);
      if (violations.length) throw new Error(`the transfer policy refuses this payment: ${violations.map((v) => v.message).join("; ")}`);

      // Today's fees per gas from a plain send's preview, scaled to a payment (a grant redemption), for
      // the preview and a default fee cap with headroom (fees can rise by then).
      const estimate = await sc
        .call<{ gas: string; estimatedFee: string; maxFee: string; balance: string; warnings: string[] }>("send.prepare", { wallet, from: account, to: recipient, amount: formatUnits(amountWei, 18) })
        .then((p) => ({ ok: true as const, ...p, ...redemptionFees(BigInt(p.gas), parseUnits(p.maxFee, 18), parseUnits(p.estimatedFee, 18)) }), (e: unknown) => ({ ok: false as const, reason: clean(e instanceof Error ? e.message : String(e)) }));
      let feeCapWei: bigint;
      if (feeCapArg !== undefined) feeCapWei = parseAmountWei(feeCapArg, "--fee-cap");
      else if (estimate.ok) feeCapWei = estimate.feeCapWei;
      else throw new Error(`the fee couldn't be estimated (${estimate.reason}); pass --fee-cap <ETH> to set the cap yourself`);

      const input = buildInput({ wallet, account, recipient, amountWei, recurrence, startLocal: start.startLocal, approx: start.approx, timezone, graceMs, times, feeCapWei, validDays, label, now: Date.now() });
      const p = await data.call<Preview>("schedule.preview", { input });
      // The payments come from the agent account, so its balance is the one that matters.
      const agent = (await data.call<{ address: string }>("wallet.agent", { wallet })).address;
      const agentEth = await sc
        .call<{ symbol: string; balance: string | null }[]>("balances", { address: agent })
        .then((b) => b.find((t) => t.symbol === "ETH")?.balance ?? null, () => null);
      const agentWei = agentEth === null ? null : parseUnits(agentEth, 18);
      if (p.platform?.supported === false) throw new Error(`scheduled payments can't be signed here: ${clean(p.platform.reason ?? "unsupported")}`);

      printTable("SCHEDULED PAYMENT: REVIEW", [
        ["Network", "Sepolia (eip155:11155111)"],
        ["From", `${addr(agent)} (the agent account of wallet '${clean(wallet)}')`],
        ["To", addr(p.recipient)],
        ["Each payment", eth(p.amountWei)],
        ["First payment", time(p.firstRunAt)],
        ["Recurrence", recurrence === "once" ? "once (one payment)" : `${recurrence}${p.maxPayments ? `, ${p.maxPayments} payments` : ", until the authorization ends"}`],
        ["Spending limit", p.maxTotalWei ? eth(p.maxTotalWei) : "each payment at most the amount above"],
        ["Fee today (estimate)", estimate.ok ? `${eth(estimate.estimatedFeeWei)}, at most ${eth(estimate.maxFeeWei)}` : `unavailable (${estimate.reason})`],
        ["Fee cap per payment", eth(p.feeCapWei)],
        ["Worst case per payment", eth(BigInt(p.amountWei) + BigInt(p.feeCapWei))],
        ["Agent balance today", agentWei === null ? "unavailable" : eth(agentWei)],
        ["Grace window", `${minutes(p.graceMs)} (later than this, the payment is missed, not sent)`],
        ["Authorization ends", time(p.validUntil)],
      ]);
      if (estimate.ok) for (const w of estimate.warnings) console.log(`  warning: ${clean(w)}`);
      if (agentWei !== null && agentWei < BigInt(p.amountWei)) {
        console.log(`  warning: the agent account holds less than one payment. Send it ETH from your main account before ${time(p.firstRunAt)}, or the payment fails.`);
      }
      const review = await data.call<SigningReview>("schedule.review", { input });
      printSigningReview(review);
      if (!review.signable) throw new Declined(review.blockReasons[0] ?? "blocked by clear-signing review");
      console.log(
        "\nThis is an instruction for AUTOMATIC future payment, not a reminder. When it is due, PAWS signs and",
        "\nbroadcasts it WITHOUT asking you again, as long as `pnpm harness schedule run` (or the PAWS app) is",
        "\nrunning with local data unlocked. Your PIN now signs on-chain grants from your agent account, limited to",
        "\nexactly this recipient, this amount and these times; only this wallet's session key can use them.",
        "\nCancel any time before it runs: pnpm harness schedule cancel <id>",
      );
      const pin = await term.askHidden(`\nPIN for '${clean(wallet)}' to authorize this schedule (Enter to cancel): `);
      if (!pin) throw new Declined("nothing was scheduled");
      const view = await data.call<ScheduleView>("schedule.create", { input, digest: review.digest, pin });
      printSchedule(view);
      console.log(`\nScheduled. Each payment comes from the agent account ${addr(view.payer ?? agent)}: keep it funded.`);
      await fund(data, term, wallet);
      const due = view.nextRunAt ?? p.firstRunAt;
      console.log(
        `\nThe first payment is due at ${time(due)}. It is made only if the scheduler is running between then and`,
        `\n${time(due + p.graceMs)} (later, it is missed and never paid automatically). Start it with:\n  pnpm harness schedule run`,
      );
      return EXIT.ok;
    });
  } catch (e) {
    if (e instanceof Declined) {
      console.log(`Cancelled: ${e.message}`);
      return EXIT.declined;
    }
    throw e;
  } finally {
    sc.stop();
  }
}

async function list(): Promise<number> {
  return withLocalData(async (data) => {
    const rows = await data.call<ScheduleView[]>("schedule.list");
    if (!rows.length) {
      console.log("\nNo schedules yet.");
      return EXIT.ok;
    }
    printTable(
      "SCHEDULES",
      rows.map((s): [string, string] => [
        s.id,
        `${s.status}; ${eth(s.amountWei)} ${s.recurrence}; next ${time(s.nextRunAt)}; ${short(s.payer ?? s.account)} -> ${short(s.recipient)}; Sepolia${s.label ? `; ${clean(s.label)}` : ""}`,
      ]),
    );
    return EXIT.ok;
  });
}

function idArg(args: Args, usage: string): string {
  const id = args.pos[1];
  if (!id || !/^[0-9a-f]{32}$/.test(id)) throw new UsageError(`${usage} (the 32-character id from \`schedule list\`)`);
  return id;
}

async function show(args: Args): Promise<number> {
  const id = idArg(args, "usage: pnpm harness schedule show <id>");
  return withLocalData(async (data) => {
    const r = await data.call<{ schedule: ScheduleView; occurrences: OccurrenceView[] }>("schedule.show", { id });
    printSchedule(r.schedule);
    printOccurrences(r.occurrences);
    return EXIT.ok;
  });
}

/** What cancelling does, in the app's terms (storage/schedules.rs revoke, scheduler.rs). */
export function cancelNotice(os: OccurrenceView[]): string[] {
  const lines = [
    "Cancelling stops every FUTURE payment here at once.",
    "A payment signed but never sent is discarded.",
  ];
  const out = os.filter((o) => o.status === "executing" || o.status === "submitted");
  if (out.length) {
    lines.push(
      `${out.length} payment(s) are already in progress (${out.map((o) => `#${o.index + 1} ${o.status}${o.txHash ? ` ${o.txHash}` : ""}`).join(", ")}).`,
      "A payment that may already be on the network CANNOT be cancelled: it can still confirm, and PAWS keeps tracking it.",
    );
  }
  return lines;
}

async function cancel(args: Args): Promise<number> {
  assertInteractive();
  const id = idArg(args, "usage: pnpm harness schedule cancel <id>");
  return withLocalData(async (data, term) => {
    const r = await data.call<{ schedule: ScheduleView; occurrences: OccurrenceView[] }>("schedule.show", { id });
    printSchedule(r.schedule);
    if (r.schedule.status === "cancelled") throw new Error("this schedule is already cancelled");
    console.log("");
    for (const l of cancelNotice(r.occurrences)) console.log(l);
    console.log("\nYour PIN cancels it now and signs one transaction from the agent account that disables its unused");
    console.log("grants on chain, so nothing can redeem them later. That transaction moves no ETH; it pays only its own gas.");
    let pin: string;
    try {
      pin = await approveWithPin(data, term, r.schedule.wallet, `cancel this schedule and revoke its grants`);
    } catch (e) {
      if (!(e instanceof Declined)) throw e;
      console.log("Kept: nothing was changed.");
      return EXIT.declined;
    }
    const v = await data.call<ScheduleView>("schedule.cancel", { id });
    console.log(`\nSchedule ${v.id} is ${v.status}. No future payment will be made.`);
    const after = await data.call<{ schedule: ScheduleView; occurrences: OccurrenceView[] }>("schedule.show", { id });
    const pending = after.occurrences.filter((o) => o.status === "executing" || o.status === "submitted");
    if (pending.length) console.log(`Still in progress (not cancellable): ${pending.map((o) => `#${o.index + 1} ${o.status}`).join(", ")}. Check with: pnpm harness schedule show ${id}`);
    await revokeOnChain(data, term, v.wallet, id, pin);
    return EXIT.ok;
  });
}

// ---- Lane B: the agent's own transactions (gas float, revoke, freeze) ------------------------------------

/** The wallet core's remote RPC is ready: its Tor client starts with the first network call. */
const torReady = (data: LocalData) => waitForTor(() => data.call("wallet.network", { method: "network.health" }));

/**
 * Shows the review, asks for the PIN (unless the caller's own approval already took it), has the wallet
 * core sign it and sends it once. False if skipped or not sent.
 */
async function agentTransaction(data: LocalData, term: Terminal, wallet: string, plan: PreparedBatchView, title: string, rows: [string, string][], verb: string, approved?: string): Promise<boolean> {
  const review = await data.call<SigningReview>("wallet.reviewBatch", { wallet, id: plan.id });
  printTable(title, [...rows, ["Sent by", `${plan.from} (the wallet's agent account)`], ["Most it can pay in fees", eth(plan.feeReserveWei)]]);
  printSigningReview(review);
  if (!review.signable) throw new Declined(review.blockReasons[0] ?? "blocked by clear-signing review");
  const pin = approved ?? (await term.askHidden(`PIN for '${clean(wallet)}' to ${verb} (Enter to skip): `));
  if (!pin) return false;
  if (plan.expiresAt < Date.now() + 3_000) throw new Declined("the approval expired: run it again and review the new numbers");
  const signed = await data.call<{ hash: string }>("wallet.batchSign", { wallet, id: plan.id, digest: review.digest, pin });
  const r = await data.call<{ status: string; detail?: string; error?: string }>("wallet.network", { method: "batch.broadcast", payload: { id: plan.id } });
  const sent = r.status === "accepted" || r.status === "already-known";
  console.log(`${sent ? "Sent" : `Not sent (${r.status})`}: ${signed.hash}${!sent && (r.error ?? r.detail) ? `: ${clean(r.error ?? r.detail ?? "")}` : ""}`);
  return sent;
}

/** Tops up the session key's gas for scheduled payments when it holds less than the next few need. */
async function fund(data: LocalData, term: Terminal, wallet: string): Promise<void> {
  await torReady(data);
  const p = await data.call<PreparedBatchView & { needed: boolean; session: string; balanceWei: string; targetWei: string }>("wallet.gasFloatPrepare", { wallet });
  if (!p.needed) {
    console.log(`The session key ${p.session} holds enough gas (${eth(p.balanceWei)}).`);
    return;
  }
  const done = await agentTransaction(
    data,
    term,
    wallet,
    p,
    "GAS FOR SCHEDULED PAYMENTS: REVIEW",
    [
      ["Pays", `${eth(p.payments[0]?.amount ?? "0")} to the session key ${p.session}`],
      ["Why", "it sends each scheduled payment and pays its gas; it can do nothing but redeem this wallet's grants"],
      ["Agent upgrade", p.kind === "upgrade" ? "yes: also enables grants and batches on the agent account (EIP-7702)" : "already done"],
    ],
    "fund the session key",
  );
  if (!done) console.log(`Skipped: payments wait until the session key holds gas. Later: pnpm harness schedule fund --wallet ${clean(wallet)}`);
}

/** Disables a cancelled schedule's unused grants on chain (until then the session key could still redeem them). */
async function revokeOnChain(data: LocalData, term: Terminal, wallet: string, id: string, approved?: string): Promise<boolean> {
  let plan: PreparedBatchView & { grants: number };
  try {
    await torReady(data);
    plan = await data.call<PreparedBatchView & { grants: number }>("wallet.revokePrepare", { wallet, schedule: id });
  } catch (e) {
    const message = clean(e instanceof Error ? e.message : String(e));
    console.log(/Nothing to revoke/.test(message) ? "Nothing left to revoke on chain." : `The on-chain revoke couldn't be prepared (${message}). Later: pnpm harness schedule revoke ${id}`);
    return false;
  }
  const done = await agentTransaction(
    data,
    term,
    wallet,
    plan,
    "REVOKE ON CHAIN: REVIEW",
    [
      ["Disables", `${plan.grants} unused grant(s) of this schedule at MetaMask's DelegationManager`],
      ["Why", "PAWS already stopped using them; until this confirms, anyone holding this wallet's session key could still redeem them"],
    ],
    "revoke them on chain",
    approved,
  );
  if (!done) console.log(`Not revoked on chain. Later: pnpm harness schedule revoke ${id}`);
  return done;
}

async function revoke(args: Args): Promise<number> {
  assertInteractive();
  const id = idArg(args, "usage: pnpm harness schedule revoke <id>");
  return withLocalData(async (data, term) => {
    const r = await data.call<{ schedule: ScheduleView; occurrences: OccurrenceView[] }>("schedule.show", { id });
    return (await revokeOnChain(data, term, r.schedule.wallet, id)) ? EXIT.ok : EXIT.declined;
  });
}

async function fundCommand(args: Args): Promise<number> {
  assertInteractive();
  const wallet = need(args, "--wallet");
  return withLocalData(async (data, term) => {
    await fund(data, term, wallet);
    return EXIT.ok;
  });
}

async function freeze(args: Args): Promise<number> {
  assertInteractive();
  const wallet = need(args, "--wallet");
  return withLocalData(async (data, term) => {
    await torReady(data);
    const plan = await data.call<PreparedBatchView>("wallet.freezePrepare", { wallet });
    console.log(
      "\nFreezing bumps your agent account's grant nonce: EVERY scheduled payment of this wallet stops, on chain and",
      "\nhere, at once. It can't be undone; schedules have to be created again (new grants, one PIN each).",
    );
    const done = await agentTransaction(data, term, wallet, plan, "FREEZE EVERYTHING: REVIEW", [["Calls", "NonceEnforcer.incrementNonce(DelegationManager): every grant of this wallet stops working"]], "freeze every scheduled payment");
    return done ? EXIT.ok : EXIT.declined;
  });
}

/** One line per payment that changed since the last read. */
export function transitions(before: Map<string, string>, now: OccurrenceView[]): string[] {
  const out: string[] = [];
  for (const o of now) {
    const key = `${o.status}|${o.attempts}|${o.txHash ?? ""}|${o.reason ?? ""}`;
    if (before.get(o.id) === key) continue;
    before.set(o.id, key);
    out.push(`payment ${o.scheduleId.slice(0, 8)} #${o.index + 1}: ${o.status} (attempts ${o.attempts})${o.txHash ? ` tx ${o.txHash}` : ""}${o.reason ? `: ${clean(o.reason)}` : ""}`);
  }
  return out;
}

async function run(): Promise<number> {
  assertInteractive();
  const term = new Terminal();
  let data: LocalData;
  try {
    // Its own process group (Unix), so Ctrl+C reaches only this process, which then stops the
    // scheduler cleanly. On Windows Ctrl+C also reaches the helper: it stops at once, and a payment
    // in flight is settled by recovery on the next run.
    data = await unlockLocalData(term, { ownProcessGroup: true });
  } finally {
    term.close(); // no more prompts: Ctrl+C now stops the scheduler
  }
  const startedAt = Date.now();
  const stamp = () => new Date().toLocaleTimeString();
  try {
    await data.call("scheduler.start");
  } catch (e) {
    await data.stop();
    throw e;
  }
  console.log(`\n[${stamp()}] Scheduler running (pid ${process.pid}). Payments that come due are signed and broadcast`);
  console.log("automatically, under each schedule's limits. Ctrl+C stops it; payments then wait until it runs again.");

  const seen = new Map<string, string>();
  let lastError: string | null = null;
  let lastNext: number | null | undefined;
  let beat: Heartbeat | null = null;
  let stopping = false;
  let quit: () => void = () => {};
  const finished = new Promise<void>((done) => (quit = done));
  const onSigint = () => {
    if (stopping) {
      console.log("\nForced stop. A payment in flight is settled on the next run (saved bytes are re-sent, never re-signed).");
      process.exit(130);
    }
    stopping = true;
    console.log(`\n[${stamp()}] Stopping: no new payments; waiting for any payment in flight (Ctrl+C again to force)…`);
    quit();
  };
  process.on("SIGINT", onSigint);
  let keepAlive: ReturnType<typeof setInterval> | undefined;

  try {
    while (!stopping) {
      const r = await data.call<StatusReply>("scheduler.status");
      const s = summarize(r.schedules ?? [], r.occurrences ?? [], Date.now());
      for (const line of transitions(seen, r.occurrences ?? [])) console.log(`[${stamp()}] ${line}`);
      if (r.scheduler.lastError !== lastError) {
        lastError = r.scheduler.lastError;
        if (lastError) console.log(`[${stamp()}] scheduler: ${clean(lastError)}`);
      }
      if (s.nextRunAt !== lastNext) {
        lastNext = s.nextRunAt;
        console.log(`[${stamp()}] next payment: ${time(s.nextRunAt)}`);
      }
      beat = { pid: process.pid, profilesDir: profilesDir(), startedAt, heartbeatAt: Date.now(), scheduler: r.scheduler, summary: s };
      writeHeartbeat(HEARTBEAT_FILE, beat);
      await Promise.race([finished, new Promise((r2) => setTimeout(r2, POLL_MS))]);
    }
    // While a payment in flight finishes, `status` keeps saying "running (stopping)", not "not running".
    const last = beat;
    if (last) keepAlive = setInterval(() => writeHeartbeat(HEARTBEAT_FILE, { ...last, stopping: true, heartbeatAt: Date.now() }), POLL_MS);
    const stopped = await data.call<{ idle: boolean }>("scheduler.stop", { timeoutMs: 150_000 });
    console.log(stopped.idle ? `[${stamp()}] Stopped. Nothing in flight.` : `[${stamp()}] Stopped with a payment still in flight: it is settled on the next run.`);
    return EXIT.ok;
  } finally {
    clearInterval(keepAlive);
    process.off("SIGINT", onSigint);
    rmSync(HEARTBEAT_FILE, { force: true });
    await data.stop();
  }
}

async function status(): Promise<number> {
  const h = liveHeartbeat(readHeartbeat(HEARTBEAT_FILE), Date.now(), profilesDir());
  if (h) {
    printTable("SCHEDULER", [
      ["Running", `yes, pid ${h.pid}, since ${time(h.startedAt)}${h.stopping ? " (stopping: waiting for a payment in flight)" : ""}`],
      ["Last heartbeat", time(h.heartbeatAt)],
      ["Last pass", time(h.scheduler.lastTickAt)],
      ["Next wake", time(h.scheduler.nextWakeAt)],
      ["Signing supported here", h.scheduler.platformSupported ? "yes" : `no${h.scheduler.platformReason ? ` (${clean(h.scheduler.platformReason)})` : ""}`],
      ["Payments in flight", String(h.scheduler.lanesInFlight)],
      ["Last error", clean(h.scheduler.lastError ?? "-")],
    ]);
    printSummary(h.summary);
    return EXIT.ok;
  }
  const last = readHeartbeat(HEARTBEAT_FILE);
  printTable("SCHEDULER", [
    ["Running", "NO: no scheduler process is running for this profile"],
    ...(last ? [["Last seen", `pid ${last.pid} at ${time(last.heartbeatAt)} (ended without cleaning up)`] as [string, string]] : []),
  ]);
  if (!process.stdin.isTTY || !process.stdout.isTTY) return EXIT.ok;
  if (!existsSync(profilesDir())) {
    console.log("No local data on this computer yet.");
    return EXIT.ok;
  }
  return withLocalData(async (data) => {
    const r = await data.call<StatusReply>("scheduler.status");
    printSummary(summarize(r.schedules ?? [], r.occurrences ?? [], Date.now()));
    console.log("\nNothing is paid while no scheduler runs. Start one with: pnpm harness schedule run");
    return EXIT.ok;
  });
}

export async function schedule(args: Args): Promise<number> {
  const sub = args.pos[0] ?? "help";
  switch (sub) {
    case "help":
      console.log(SCHEDULE_HELP);
      return EXIT.ok;
    case "create":
      return create(args);
    case "list":
      return list();
    case "show":
      return show(args);
    case "cancel":
      return cancel(args);
    case "revoke":
      return revoke(args);
    case "fund":
      return fundCommand(args);
    case "freeze":
      return freeze(args);
    case "run":
      return run();
    case "status":
      return status();
    default:
      throw new UsageError(`unknown schedule command '${sub}' (create, list, show, cancel, revoke, fund, freeze, run, status)`);
  }
}
