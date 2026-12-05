// @pipeline verified-reads
/**
 * The failure text of a read that couldn't be verified, and how to recognise it. Its own file with no
 * imports: src/swap/aggregator.ts uses it and runs in the browser (the agent pipeline), where the rest
 * of src/verify (Node only: fs, the light client) must never be bundled.
 */

/** What a signing read says when it can't be verified (the RPC error message, so it survives viem's wrapping). */
export const UNVERIFIED_MESSAGE = "The wallet couldn't verify this against the Ethereum network right now, so nothing was done. Try again in a minute.";

/** True when `e` (or the error it wraps) is a failed verification, not an answer from the chain. */
export function isUnverified(e: unknown): boolean {
  return e instanceof Error && e.message.includes(UNVERIFIED_MESSAGE);
}
