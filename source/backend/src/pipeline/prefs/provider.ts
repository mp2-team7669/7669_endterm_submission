/**
 * Preferences from chat: the pipeline's ContextProvider (recordTurn) and PreferenceSource (saved
 * settings for the system prompt) in one object.
 *
 * After each turn the user's own message (never tool output, web text or the model's reply) goes to
 * the extractor. What comes back passes only with closed-list values (appValue):
 *   - display currency is saved at once (a wrong one is only cosmetic) and can be undone;
 *   - default network and default account become a question (one per key; a newer one replaces it),
 *     saved only when the user confirms. They change where money moves, so they are never saved
 *     without a yes.
 * Contacts, scheduled jobs and confirmation settings never come from here.
 *
 * Questions and the undo live in memory only and are dropped by reset() (end of a conversation,
 * a lock). Labels are fixed sentences built from the checked value, never the user's text.
 * Nothing here throws into a turn: a failing extractor, wallet list or store means "no suggestion".
 */
import { CHAINS } from "../../chain/config";
import type { Platform, PreferenceKey, WalletSummary } from "../../platform/types";
import type { ContextProvider, ConversationContext, TurnRecord } from "../../schemas/harness";
import type { PreferenceSource, SavedPreferences } from "../harness/preferences";
import { appValue, resolveAccount } from "./analyze";
import type { Extractor } from "./extractor";

type Store = NonNullable<Platform["preferences"]>;
type AskedKey = Exclude<PreferenceKey, "display_currency">;

export interface PendingPref {
  id: string;
  key: AskedKey;
  /** CAIP-2 (network) or CAIP-10 (account), as it would be saved. */
  value: string;
  /** "Make Sepolia your default network?" */
  label: string;
}

export type PrefEvent =
  | { type: "saved"; key: "display_currency"; value: string; label: string }
  | { type: "asked"; item: PendingPref }
  | { type: "confirmed" | "dismissed"; item: PendingPref }
  | { type: "undone"; key: "display_currency"; value: string | null };

export interface PreferenceProviderOptions {
  extractor: Extractor;
  store: Store;
  /** The user's wallets, to match an account mention (Platform.wallet.listWallets). */
  wallets: () => Promise<WalletSummary[]>;
  newId?: () => string;
}

const SKIP_OUTCOMES = new Set<string>(["blocked", "error"]);
const CAIP10 = /^(eip155:[1-9][0-9]*):(0x[0-9a-fA-F]{40})$/;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function networkLabel(caip2: string): string | null {
  return Object.hasOwn(CHAINS, caip2) ? `Make ${CHAINS[caip2]!.name} your default network?` : null;
}

function accountLabel(caip10: string): string | null {
  const m = CAIP10.exec(caip10);
  return m ? `Make account ${short(m[2]!)} your default account?` : null;
}

/** The account still exists among the user's wallets. */
async function accountExists(caip10: string, wallets: () => Promise<WalletSummary[]>): Promise<boolean> {
  const m = CAIP10.exec(caip10);
  if (!m) return false;
  const list = await wallets();
  return list.some((w) => w.accounts.some((a) => a.chainId === m[1] && a.address.toLowerCase() === m[2]!.toLowerCase()));
}

export class PreferenceProvider implements ContextProvider, PreferenceSource {
  private queue: Promise<void> = Promise.resolve();
  private asked = new Map<AskedKey, PendingPref>();
  private undoTo: { value: string | null } | null = null;
  private readonly listeners = new Set<(e: PrefEvent) => void>();
  private readonly newId: () => string;

  constructor(private readonly o: PreferenceProviderOptions) {
    this.newId = o.newId ?? (() => globalThis.crypto.randomUUID());
  }

  // ---- ContextProvider -------------------------------------------------------------------------

  /** Preferences reach the model through the system message (get()), not as context. */
  async getContext(_sessionId: string): Promise<ConversationContext> {
    return { summary: "", facts: [] };
  }

  /** Queues the message; turns are handled in order. Never rejects. */
  recordTurn(_sessionId: string, turn: TurnRecord): Promise<void> {
    if (SKIP_OUTCOMES.has(turn.outcome)) return Promise.resolve();
    this.queue = this.queue.then(() => this.handle(turn.text, (e) => this.emit(e))).catch(() => {});
    return this.queue;
  }

  /**
   * The app's background job (prefs/background.ts): extracts from one message, queued like
   * recordTurn, and returns its events instead of emitting them, so the job decides whether they go
   * under the reply or arrive later. Rejects when the extractor (or the store) fails, so the job can
   * say so; the queue goes on either way.
   */
  extract(text: string): Promise<PrefEvent[]> {
    const events: PrefEvent[] = [];
    const run = this.queue.then(() => this.handle(text, (e) => events.push(e)));
    this.queue = run.catch(() => {});
    return run.then(() => events);
  }

  // ---- PreferenceSource ------------------------------------------------------------------------

  async get(): Promise<SavedPreferences> {
    return this.o.store.get();
  }

  // ---- for the app or the terminal ---------------------------------------------------------------

  /** Resolves when every queued message has been handled. */
  idle(): Promise<void> {
    return this.queue;
  }

  onChange(listener: (e: PrefEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  pending(): PendingPref[] {
    return [...this.asked.values()].map((p) => ({ ...p }));
  }

  /** Saves a question's value after checking it again. False when it is gone, no longer valid, or can't be saved. */
  async confirm(id: string): Promise<boolean> {
    const item = [...this.asked.values()].find((p) => p.id === id);
    if (!item) return false;
    this.asked.delete(item.key);
    try {
      const ok = item.key === "default_network" ? networkLabel(item.value) !== null : await accountExists(item.value, this.o.wallets);
      if (!ok) return false;
      await this.o.store.set(item.key, item.value);
    } catch {
      return false;
    }
    this.emit({ type: "confirmed", item });
    return true;
  }

  dismiss(id: string): boolean {
    const item = [...this.asked.values()].find((p) => p.id === id);
    if (!item) return false;
    this.asked.delete(item.key);
    this.emit({ type: "dismissed", item });
    return true;
  }

  /** Puts back the display currency from before the last automatic save. False when there is nothing to undo. */
  async undo(): Promise<boolean> {
    const u = this.undoTo;
    if (!u) return false;
    this.undoTo = null;
    try {
      if (u.value === null) await this.o.store.clear("display_currency");
      else await this.o.store.set("display_currency", u.value);
    } catch {
      return false;
    }
    this.emit({ type: "undone", key: "display_currency", value: u.value });
    return true;
  }

  /** Drops these questions without an event (a job that finished after the chat ended). */
  drop(ids: readonly string[]): void {
    for (const [key, item] of this.asked) if (ids.includes(item.id)) this.asked.delete(key);
  }

  /** Drops the questions and the undo (end of a conversation, a lock). */
  reset(): void {
    this.asked.clear();
    this.undoTo = null;
  }

  // ---- internals -----------------------------------------------------------------------------------

  private emit(e: PrefEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        // a listener's failure is not the turn's
      }
    }
  }

  private async handle(text: string, emit: (e: PrefEvent) => void): Promise<void> {
    const found = (await this.o.extractor.analyze(text)).map(appValue).filter((v) => v !== null);
    if (!found.length) return;
    const saved = await this.o.store.get();
    let wallets: WalletSummary[] | null = null;
    for (const v of found) {
      if (v.key === "display_currency") {
        if (saved.display_currency === v.value) continue;
        await this.o.store.set("display_currency", v.value);
        this.undoTo = { value: saved.display_currency ?? null };
        saved.display_currency = v.value;
        emit({ type: "saved", key: "display_currency", value: v.value, label: `Saved: amounts in ${v.value}` });
        continue;
      }
      let value: string | null;
      let label: string | null;
      if (v.key === "default_network") {
        value = v.value;
        label = networkLabel(value);
      } else {
        wallets ??= await this.o.wallets();
        value = resolveAccount(v.candidate, wallets);
        label = value ? accountLabel(value) : null;
      }
      if (!value || !label || saved[v.key] === value || this.asked.get(v.key)?.value === value) continue;
      const item: PendingPref = { id: this.newId(), key: v.key, value, label };
      this.asked.set(v.key, item);
      emit({ type: "asked", item });
    }
  }
}
