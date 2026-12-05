/**
 * Where a value for a request comes from (docs/tasks/app-wiring-and-memory.md §3). One function holds
 * the order, so every caller agrees:
 *
 *   1. the current message   (what the user typed now)
 *   2. session memory        (what the user said earlier in this chat: newer than saved data)
 *   3. global saved data     (the address book, saved preferences)
 *   4. ask the user
 *
 * The most recent thing the user said wins, but never silently: when a used value disagrees with a
 * lower source (an address book entry for the same person), the result carries a `collision`, which
 * the reply and the review card show with both full addresses. A mismatch is exactly what address
 * poisoning or a wrong paste looks like.
 *
 * This order is for VALUES only (recipient, address, ENS, token). Policies and safety settings (the
 * transfer policy, the default-account rule, Phase 4's safety preferences) are always global: session
 * memory never holds them, so nothing here can override one. Session memory never writes global data.
 */

export type ValueSource = "current" | "session" | "global";

export interface ValueCandidates<T> {
  current?: T | null;
  session?: T | null;
  global?: T | null;
}

export interface ResolvedValue<T> {
  /** null → ask the user. */
  value: T | null;
  source: ValueSource | "ask";
  /** A lower source holding a different value (shown, never silently dropped). */
  collision: { other: T; otherSource: ValueSource } | null;
}

const ORDER: readonly ValueSource[] = ["current", "session", "global"];

export function resolveValue<T>(c: ValueCandidates<T>, same: (a: T, b: T) => boolean = (a, b) => a === b): ResolvedValue<T> {
  const present = ORDER.flatMap((s) => {
    const v = c[s];
    return v === null || v === undefined ? [] : [{ source: s, value: v }];
  });
  const first = present[0];
  if (!first) return { value: null, source: "ask", collision: null };
  const other = present.slice(1).find((p) => !same(p.value, first.value));
  return { value: first.value, source: first.source, collision: other ? { other: other.value, otherSource: other.source } : null };
}

/** Addresses compare case-insensitively. */
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
