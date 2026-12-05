/**
 * Reads shared within one app turn (app.ts): the same read asked twice in a turn (the address book by the
 * glued-word splitter and by the turn's data load, Prompt Guard on the same text and stage by an app route's
 * check and then by the turn) is made once. Never across turns: app.ts makes a new one per turn and drops it
 * after. The key names the wallet, so a turn that switches wallet reads again. A failed read is not kept: the
 * next caller reads again and sees its own result. Each caller gets its own copy, so one can't change another's.
 */
export class TurnReads {
  private readonly memo = new Map<string, Promise<unknown>>();

  /** `read()` once per key in this turn; `key` must name everything the result depends on (wallet, arguments). */
  once<T>(key: string, read: () => Promise<T>): Promise<T> {
    let p = this.memo.get(key) as Promise<T> | undefined;
    if (!p) {
      const started = read();
      p = started;
      this.memo.set(key, started);
      started.catch(() => {
        if (this.memo.get(key) === started) this.memo.delete(key);
      });
    }
    return p.then((v) => structuredClone(v));
  }

  /** Forgets every read whose key starts with `prefix` (after a write to what it read). */
  drop(prefix: string): void {
    for (const k of [...this.memo.keys()]) if (k.startsWith(prefix)) this.memo.delete(k);
  }
}
