/**
 * In-memory session store for the harness (docs/tasks/harness-pipeline.md, WP6).
 *
 * One session per sessionId (one chat), holding:
 *   - the EntityVault: refs for masked values, stable within the session (§5)
 *   - the pending request: at most one (step 3b), dropped once expired
 *   - the canary: a random marker placed in the system prompt; seen in any output -> blocked (step 6c)
 *
 * Memory only: nothing here is persisted or logged. The number of sessions is bounded; the least
 * recently used one is evicted first. Time comes from an injectable clock so tests can move it.
 */
import { newCanary } from "./buildPrompt";
import type { PendingRequest } from "../../schemas/harness";
import { EntityVault } from "./entities";
import { isExpired } from "./pending";

export interface Session {
  readonly id: string;
  readonly vault: EntityVault;
  /** Random per session; never shown to the user, never derived from user data. */
  readonly canary: string;
  pending: PendingRequest | null;
  readonly createdAt: number;
  lastActivity: number;
}

export interface SessionStoreOptions {
  /** Most sessions kept; the least recently used is evicted beyond it. Default 64. */
  maxSessions?: number;
  now?: () => number;
  /** For tests: the vault of a new session. */
  newVault?: () => EntityVault;
  /** For tests: the canary of a new session. */
  newCanary?: () => string;
}

const SESSION_ID = /^[\w.:-]{1,128}$/;

/**
 * The session's canary (step 6c). One format for the whole harness: buildPrompt's newCanary()
 * ("PAWS-CANARY-" + 16 random letters), which buildPrompt also validates; letters only, so the
 * masking gate never rewrites it.
 */
export function makeCanary(): string {
  return newCanary();
}

export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly max: number;
  private readonly now: () => number;
  private readonly newVault: () => EntityVault;
  private readonly newCanary: () => string;

  constructor(opts: SessionStoreOptions = {}) {
    this.max = Math.max(1, opts.maxSessions ?? 64);
    this.now = opts.now ?? Date.now;
    this.newVault = opts.newVault ?? (() => EntityVault.forSession());
    this.newCanary = opts.newCanary ?? makeCanary;
  }

  /** The session, created on first use. Marks it as most recently used. */
  get(sessionId: string): Session {
    if (!SESSION_ID.test(sessionId)) throw new Error("invalid session id");
    const now = this.now();
    let s = this.sessions.get(sessionId);
    if (s) {
      this.sessions.delete(sessionId); // re-insert: Map order is the LRU order
    } else {
      s = { id: sessionId, vault: this.newVault(), canary: this.newCanary(), pending: null, createdAt: now, lastActivity: now };
    }
    s.lastActivity = now;
    this.sessions.set(sessionId, s);
    while (this.sessions.size > this.max) this.sessions.delete(this.sessions.keys().next().value!);
    return s;
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** The pending request, or null. An expired one is dropped here and reported as null. */
  getPending(sessionId: string): PendingRequest | null {
    const s = this.sessions.get(sessionId);
    if (!s?.pending) return null;
    if (isExpired(s.pending, this.now())) {
      s.pending = null;
      return null;
    }
    return s.pending;
  }

  /**
   * Replaces the pending request (there is only ever one). A pending request belongs to its session:
   * one with another sessionId is refused.
   */
  setPending(sessionId: string, pending: PendingRequest | null): void {
    if (pending && pending.sessionId !== sessionId) throw new Error("pending request belongs to another session");
    this.get(sessionId).pending = pending;
  }

  /** Drop the pending request (cancel, refusal, another action, or handed to the LLM). */
  clearPending(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s) s.pending = null;
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  get size(): number {
    return this.sessions.size;
  }
}
