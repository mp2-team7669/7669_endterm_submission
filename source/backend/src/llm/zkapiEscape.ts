// @pipeline zkapi-payment
/**
 * When to offer the user an escape: leaving the zkAPI vault without the operator. Escape is for an operator that is
 * cheating or gone; it is irreversible (the note is spent, an unsettled connection concedes its budget, a 1-hour
 * challenge period), so it is offered only on evidence, never started here: the app asks, and the user approves with
 * the PIN (commands/zkapi.rs signs it).
 *   - withheld: the operator's signed balance didn't match what PAWS measured (Rust withholds the note): at once;
 *   - operator unreachable: the node fails paid connections (unreachable, or gone before serving the setup), or the
 *     last connection can't be settled, at least MIN_FAILURES times over UNREACHABLE_MS with no success in between.
 *     One failure, or a node restart, is not enough.
 *   - settlement overdue: the last connection's successor is still missing past serverd's settlement window (the
 *     journal knows when it was paid, so this holds across restarts, e.g. after the app was killed mid-conversation):
 *     at once; until it arrives the note can't pay anything.
 * A Withdraw the operator refuses is the third reason; the Settings panel sees that one itself.
 * Each reason is offered at most once per REOFFER_MS, so a "not now" isn't asked again on every message.
 */
import type { ConnectionEvent } from "./routstr";
import { OVERDUE } from "./zkapiFlow";

export type EscapeReason = "withheld" | "operator_unreachable" | "settlement_overdue";

export const UNREACHABLE_MS = 10 * 60_000;
export const MIN_FAILURES = 3;
export const REOFFER_MS = 30 * 60_000;

/** The step loop's reasons that mean the node answered with an error or didn't settle (zkapiFlow.ts): an HTTP status
 *  came back, so this computer and Tor worked. A thrown fetch (no status) is not evidence. */
const OPERATOR_REASONS = [/successor isn't ready/, /could not be settled/, /^the node's offer or note tree: HTTP/, /^serverd's attestation: HTTP/];
const WITHHELD = "the zkAPI note is withheld";

export class OperatorWatch {
  private since: number | null = null;
  private failures = 0;
  private offered: Partial<Record<EscapeReason, number>> = {};

  constructor(private readonly now: () => number = Date.now) {}

  /** The step loop's outcome before a call: withheld, or an operator that didn't settle. */
  flow(outcome: { mode: string; reason?: string }): EscapeReason | null {
    if (outcome.mode !== "unpaid" || !outcome.reason) return null;
    if (outcome.reason === WITHHELD) return this.offer("withheld");
    if (outcome.reason === OVERDUE) return this.offer("settlement_overdue");
    return OPERATOR_REASONS.some((r) => r.test(outcome.reason!)) ? this.failed() : null;
  }

  /** A paid connection's setup (routstr.ts ConnectionEvent): only the node's own failures count; a failure on this
   *  side (NEAR's attestation, the route's Tor, a connection closed here) is no evidence against the operator. */
  connection(state: ConnectionEvent): EscapeReason | null {
    if (state === "open") {
      this.since = null;
      this.failures = 0;
      return null;
    }
    return state === "node_failed" ? this.failed() : null;
  }

  private failed(): EscapeReason | null {
    const now = this.now();
    this.since ??= now;
    this.failures++;
    return this.failures >= MIN_FAILURES && now - this.since >= UNREACHABLE_MS ? this.offer("operator_unreachable") : null;
  }

  private offer(reason: EscapeReason): EscapeReason | null {
    const now = this.now();
    const last = this.offered[reason];
    if (last !== undefined && now - last < REOFFER_MS) return null;
    this.offered[reason] = now;
    return reason;
  }
}
