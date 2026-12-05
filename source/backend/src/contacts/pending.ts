// @pipeline contacts
/**
 * Contacts waiting for the user's approval card (goal contact-approval). In memory only: a card
 * disappears with a new chat, when the app agent is rebuilt (lock, restart) or after PENDING_TTL_MS.
 * Taking a card removes it, so one card saves at most once.
 */
import type { HarnessContext } from "../schemas/harness";
import type { ContactCandidate } from "./fromChat";

/** How long a card can be approved. */
export const PENDING_TTL_MS = 10 * 60 * 1000;

export interface PendingContact extends ContactCandidate {
  id: string;
  sessionId: string;
  createdAt: number;
  /** The wallet and account the message was sent for (their addresses count as the user's own). */
  ctx?: HarnessContext;
}

/** Cards waiting for a tap, by id: one use each, gone after PENDING_TTL_MS or a new chat. */
export class PendingCards<T extends { id: string; createdAt: number }> {
  private readonly items = new Map<string, T>();

  constructor(protected readonly now: () => number = () => Date.now()) {}

  put(item: T): T {
    this.items.set(item.id, item);
    return item;
  }

  /** Removes and returns the card, or null if it is unknown, used or expired. */
  take(id: string): T | null {
    const item = this.items.get(id);
    if (!item) return null;
    this.items.delete(id);
    return this.now() - item.createdAt <= PENDING_TTL_MS ? item : null;
  }

  /** Removes the card; false if there was none. */
  drop(id: string): boolean {
    return this.items.delete(id);
  }

  /** A new chat: every card goes. */
  clear(): void {
    this.items.clear();
  }
}

export class PendingContacts extends PendingCards<PendingContact> {
  constructor(
    private readonly newId: () => string,
    now: () => number = Date.now,
  ) {
    super(now);
  }

  add(sessionId: string, c: ContactCandidate, ctx?: HarnessContext): PendingContact {
    return this.put({ id: this.newId(), sessionId, name: c.name, address: c.address, createdAt: this.now(), ...(c.warning ? { warning: c.warning } : {}), ...(ctx ? { ctx } : {}) });
  }
}
