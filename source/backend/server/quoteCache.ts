// @pipeline verified-reads
/**
 * Swap quotes kept for the verified block they were computed on. A quote is served again only while
 * that block is still the newest verified head; if the head moved while it was being computed, it is
 * not kept at all. Quotes asked for in the last `watchMs` are "watched": the bridge recomputes them on
 * each new head so the next ask is instant. A swap's minimum output never comes from here (swap.prepare
 * quotes again on a fresh head).
 */
export interface QuoteCacheOptions<P, Q> {
  compute: (params: P) => Promise<Q>;
  /** The newest verified head, or null before verification runs (then nothing is cached). */
  head: () => bigint | null;
  now?: () => number;
}

interface Entry<P, Q> {
  head: bigint;
  result: Promise<Q>;
  params: P;
  asked: number;
}

/** A quote asked for within this long is "watched" (recomputed on each new head). */
const watchMs = 120_000;

export function createQuoteCache<P, Q>(opts: QuoteCacheOptions<P, Q>) {
  const now = opts.now ?? Date.now;
  const entries = new Map<string, Entry<P, Q>>();

  function compute(key: string, params: P, asked: number): Promise<Q> {
    const before = opts.head();
    const result = opts.compute(params);
    result.then(
      () => {
        const after = opts.head();
        if (before !== null && before === after) entries.set(key, { head: before, result, params, asked });
        else entries.delete(key);
      },
      () => entries.delete(key),
    );
    for (const [k, e] of entries) if (k !== key && now() - e.asked > watchMs) entries.delete(k);
    return result;
  }

  return {
    /** The quote for `params`: cached if computed on the current head, else computed now. */
    get(params: P): Promise<Q> {
      const key = JSON.stringify(params);
      const head = opts.head();
      const hit = entries.get(key);
      if (hit && head !== null && hit.head === head) {
        hit.asked = now();
        return hit.result;
      }
      return compute(key, params, now());
    },
    /** Quotes asked for recently that were computed on an older head than the current one. */
    stale(): { params: P; refresh: () => Promise<Q> }[] {
      const head = opts.head();
      return [...entries]
        .filter(([, e]) => now() - e.asked < watchMs && e.head !== head)
        .map(([key, e]) => ({ params: e.params, refresh: () => compute(key, e.params, e.asked) }));
    },
    /** Whether anyone asked for a quote recently (then the head is kept fresher). */
    watching: () => [...entries.values()].some((e) => now() - e.asked < watchMs),
  };
}
