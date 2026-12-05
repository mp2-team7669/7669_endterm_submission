/**
 * Session memory as the app agent runs it (docs/tasks/app-wiring-and-memory.md Phase 3). It feeds the
 * pipeline through its two optional hooks (agent.ts): `classify` (resolution right after
 * classifyIntent, before the pending merge) and `sessionSummary` (the masked "earlier in this chat"
 * block). Storage is Platform.sessionMemory (Rust, the encrypted database).
 *
 * Per turn: begin (start / touch the session) → [contacts from chat recorded as their own turn] →
 * load the window → the pipeline turn → record what the user's message mentioned.
 * Storage locked or failing → no memory this turn, `skipped` says so, the turn still runs.
 * Session memory never writes global data (contacts, preferences, safety settings).
 */
import { getAddress, isAddress } from "viem";
import { nameKey } from "../../contacts/nameKey";
import type { ContactCandidate } from "../../contacts/fromChat";
import type { Platform, SessionOutcome } from "../../platform/types";
import type { HarnessResponse } from "../../schemas/harness";
import type { IntentResult } from "../../schemas/intent";
import { sessionMemoryOptions, type SecurityConfig, type SessionMemoryOptions } from "../../security/switches";
import { SEPOLIA } from "../../chain/config";
import { shortAddress } from "./prechecks/recipient";
import { linkTarget, mentionInputs, turnRecord } from "./memory/record";
import { resolveReferences, type Ask, type MemorySnapshot, type Resolution } from "./memory/resolve";
import { sessionSummaryText } from "./memory/summary";
import { resolveValue, sameAddress } from "./sources";

export const MEMORY_LOCKED = "Session memory is unavailable: local data is locked.";
export const MEMORY_UNAVAILABLE = "Session memory is unavailable.";

/** A value the reply and the card mark "(from your earlier message)". */
export interface MemoryValue {
  kind: "person" | "address" | "token";
  /** The address / name / token used. */
  value: string;
  /** The person it belongs to, if any. */
  person: string | null;
  /** Only labelled an address typed in this message. */
  labelOnly: boolean;
}

/** Session memory and the address book disagree about a person's address (§3). */
export interface Collision {
  name: string;
  /** The address used (from this chat), full and checksummed. */
  sessionAddress: string;
  /** The address book's, full and checksummed. */
  bookAddress: string;
}

export interface MemoryAnnotations {
  /** Fixed lines for the reply. */
  notes: string[];
  fromMemory: MemoryValue[];
  collision: Collision | null;
  /** The response with a "Who do you mean …?" question, when rule A asks. */
  response: HarnessResponse;
}

const EMPTY: MemorySnapshot = { turns: [], mentions: [] };
const outcomeOf = (r: HarnessResponse): SessionOutcome =>
  r.kind === "batch_draft"
    ? "draft"
    : r.kind === "tx_form"
      ? "clarify"
      : r.kind === "document" || r.kind === "payment_link"
        ? "answer"
        : r.kind;
const LOCKED = /\blocked\b/i;

const list = (xs: readonly string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
/**
 * The memory lines. With `full` (the user's always_full_address safety setting, Phase 4) every
 * address in them is shown in full; otherwise shortened as before.
 */
export function memoryLinesFor(full: boolean) {
  const addr = (a: string) => (full ? a : shortAddress(a));
  const short = (v: string) => (isAddress(v, { strict: false }) ? addr(v) : v);
  return {
    sending: (who: string) => `Sending to ${who} (from your earlier message).`,
    label: (address: string, person: string) => `To ${short(address)} (${person}, from your earlier message).`,
    address: (address: string, person: string | null) => `Sending to ${short(address)}${person ? ` (${person})` : ""} (from your earlier message).`,
    token: (symbol: string) => `Using ${symbol} (from your earlier message).`,
    collision: (c: Collision) => `Using ${addr(c.sessionAddress)}, the address you gave for ${c.name} earlier in this chat. Your address book has ${c.name} as ${addr(c.bookAddress)}.`,
    collisionLabel: (c: Collision) => `Your address book has ${c.name} as ${addr(c.bookAddress)}, not ${addr(c.sessionAddress)}. Check the address before you sign.`,
    ask: (a: Ask) => (a.kind === "token" ? `Which token do you mean: ${list(a.options)}?` : a.kind === "address" ? `Which address do you mean: ${list(a.options.map(short))}?` : `Who do you mean: ${list(a.options)}?`),
  };
}

export const memoryLines = memoryLinesFor(false);

export class AppMemory {
  private opts: SessionMemoryOptions;
  private readonly turnNo = new Map<string, number>();
  private readonly started = new Set<string>();
  /** Resolutions of a turn that asked something back, for the draft that follows. */
  private readonly carried = new Map<string, Resolution[]>();
  /** Rule A's question, held while another question (the ambiguity one) is asked first. */
  private readonly carriedAsk = new Map<string, Ask>();
  private snapshot: MemorySnapshot = EMPTY;
  private available = false;
  private problem: string | null = null;
  private last: { result: IntentResult; resolutions: Resolution[]; ask: Ask | null } | null = null;

  constructor(private readonly platform: Platform) {
    this.opts = sessionMemoryOptions({} as SecurityConfig);
  }

  get options(): SessionMemoryOptions {
    return this.opts;
  }

  private fail(e: unknown): void {
    this.available = false;
    this.snapshot = EMPTY;
    this.problem ??= LOCKED.test(e instanceof Error ? e.message : String(e)) ? MEMORY_LOCKED : MEMORY_UNAVAILABLE;
  }

  /** Start of a turn: options, then start or touch the session. Never throws. */
  async begin(sessionId: string, cfg: SecurityConfig | null): Promise<void> {
    this.opts = sessionMemoryOptions(cfg ?? ({} as SecurityConfig));
    this.snapshot = EMPTY;
    this.last = null;
    this.problem = null;
    this.available = false;
    if (!this.opts.enabled) return;
    const store = this.platform.sessionMemory;
    if (!store) {
      this.problem = MEMORY_UNAVAILABLE;
      return;
    }
    try {
      let live = this.started.has(sessionId) && (await store.touch(sessionId, this.opts.retentionMs));
      if (!live) {
        // First message of this chat, or the session expired: a fresh memory.
        await store.start(sessionId, this.opts.retentionMs);
        this.started.add(sessionId);
        this.turnNo.set(sessionId, 0);
        this.carried.delete(sessionId);
        this.carriedAsk.delete(sessionId);
        live = true;
      }
      this.available = live;
    } catch (e) {
      this.fail(e);
    }
  }

  /** Loads the window the resolution and the summary use. Never throws. */
  async load(sessionId: string): Promise<void> {
    if (!this.available) return;
    try {
      this.snapshot = await this.platform.sessionMemory!.recent(sessionId, this.opts.windowTurns);
    } catch (e) {
      this.fail(e);
    }
  }

  /** The pipeline's `classify`: classifyIntent, then rule A on the loaded window. */
  resolve(text: string, result: IntentResult): IntentResult {
    if (!this.opts.enabled) return result;
    const out = resolveReferences(text, result, this.snapshot);
    this.last = out;
    return out.result;
  }

  /** What the last `resolve` did (tests and the UI notes). */
  get lastResolution(): { resolutions: readonly Resolution[]; ask: Ask | null } {
    return { resolutions: this.last?.resolutions ?? [], ask: this.last?.ask ?? null };
  }

  /** The pipeline's `sessionSummary`. */
  summary(): string | null {
    return this.opts.enabled && this.available ? sessionSummaryText(this.snapshot) : null;
  }

  /**
   * Contacts from chat that passed every rule (goal contact-approval: before the user presses Save; a
   * refused one is never recorded): their own turn (person + linked address), so "him" can mean them
   * next. Only this chat's memory; the address book is not touched.
   */
  async recordContacts(sessionId: string, saved: readonly ContactCandidate[]): Promise<void> {
    if (!this.available || !saved.length) return;
    const store = this.platform.sessionMemory!;
    const turn = this.turnNo.get(sessionId) ?? 0;
    try {
      const seqs: number[] = [];
      for (const c of saved) {
        const [p] = await store.addMentions(sessionId, turn, [{ kind: "person", value: c.name }]);
        if (p === undefined) continue;
        const [a] = await store.addMentions(sessionId, turn, [{ kind: "address", value: c.address, linkedTo: p }]);
        seqs.push(p, ...(a === undefined ? [] : [a]));
      }
      await store.addTurn(sessionId, turn, [], "answer", seqs);
      this.turnNo.set(sessionId, turn + 1);
    } catch (e) {
      this.fail(e);
    }
  }

  /** After the turn: what the user's message mentioned (§5.2). Never throws. */
  async record(sessionId: string, text: string, response: HarnessResponse, isMeta: boolean): Promise<void> {
    if (!this.available) return;
    const rec = turnRecord({ text, result: this.last?.result ?? null, outcome: response.kind, isMeta });
    if (!rec) return;
    const store = this.platform.sessionMemory!;
    const turn = this.turnNo.get(sessionId) ?? 0;
    const resolutions = this.last?.resolutions ?? [];
    try {
      const { people, rest } = mentionInputs(rec);
      const personSeqs = people.length ? await store.addMentions(sessionId, turn, people) : [];
      const byName = new Map(rec.people.map((n, i) => [nameKey(n), personSeqs[i]!] as const).filter(([, s]) => s !== undefined));
      const restItems = rest(linkTarget(rec, resolutions, byName));
      const restSeqs = restItems.length ? await store.addMentions(sessionId, turn, restItems) : [];
      const used = resolutions.flatMap((r) => [r.seq, ...(r.personSeq === null ? [] : [r.personSeq])]);
      await store.addTurn(sessionId, turn, rec.intents, outcomeOf(response), [...new Set([...personSeqs, ...restSeqs, ...used])]);
      this.turnNo.set(sessionId, turn + 1);
    } catch (e) {
      this.fail(e);
    }
  }

  /**
   * The reply's memory lines, the card's "(from your earlier message)" values and any collision with
   * the address book; and rule A's question when it asks. Resolutions of a turn that asked something
   * back are kept for the draft that follows (e.g. after the ambiguity question).
   */
  async annotate(sessionId: string, response: HarnessResponse, opts: { fullAddress?: boolean } = {}): Promise<MemoryAnnotations> {
    const memoryLines = memoryLinesFor(opts.fullAddress === true);
    const rule = response.audit.rule;
    // Replies about another (older) request or about nothing: no memory lines.
    const unrelated = rule === "pending.ask_again" || rule.startsWith("pending.dropped") || rule.startsWith("pending.nothing") || rule === "pending.cancelled";
    let resolutions = this.last?.resolutions ?? [];
    if (!resolutions.length && (response.kind === "draft" || response.kind === "clarify")) resolutions = this.carried.get(sessionId) ?? [];
    let ask = this.last?.ask ?? null;
    if (!ask && response.kind === "clarify") ask = this.carriedAsk.get(sessionId) ?? null;
    if (response.kind === "clarify" && !unrelated) {
      if (resolutions.length) this.carried.set(sessionId, resolutions);
      if (ask) this.carriedAsk.set(sessionId, ask);
    } else {
      this.carried.delete(sessionId);
      this.carriedAsk.delete(sessionId);
    }
    let out = response;
    const askSlot = ask?.kind === "token" ? "token" : "recipient";
    if (ask && response.kind === "clarify" && response.missing.includes(askSlot)) {
      const parts = response.text.split("\n\n");
      parts[parts.length - 1] = memoryLines.ask(ask);
      out = { ...response, text: parts.join("\n\n") };
      this.carriedAsk.delete(sessionId);
    }
    if (response.kind === "blocked" || response.kind === "error" || unrelated) return { notes: [], fromMemory: [], collision: null, response: out };

    const notes: string[] = [];
    const fromMemory: MemoryValue[] = [];
    let collision: Collision | null = null;
    for (const r of resolutions) {
      if (r.kind === "token") {
        notes.push(memoryLines.token(r.value));
        fromMemory.push({ kind: "token", value: r.value, person: null, labelOnly: false });
        continue;
      }
      const labelOnly = r.slot === null;
      fromMemory.push({ kind: r.kind, value: r.value, person: r.person, labelOnly });
      if (r.kind === "person" && r.slot === "recipient_name") notes.push(memoryLines.sending(r.value));
      else if (r.person && (labelOnly || r.kind === "person")) notes.push(memoryLines.label(r.value, r.person));
      else notes.push(memoryLines.address(r.value, r.person));
      if (!collision && r.person && isAddress(r.value, { strict: false })) {
        const book = await this.bookAddress(r.person);
        // §3: typed now (label only) or from this chat, against the address book
        const v = resolveValue({ [labelOnly ? "current" : "session"]: getAddress(r.value), global: book?.address ?? null }, sameAddress);
        if (book && v.collision) {
          collision = { name: book.name, sessionAddress: getAddress(r.value), bookAddress: book.address };
          notes.push(labelOnly ? memoryLines.collisionLabel(collision) : memoryLines.collision(collision));
        }
      }
    }
    return { notes, fromMemory, collision, response: out };
  }

  /** The address book's address for a person (one Sepolia contact with that name), if any. */
  private async bookAddress(person: string): Promise<{ name: string; address: string } | null> {
    try {
      const rows = (await this.platform.contacts?.list()) ?? [];
      const same = rows.filter((r) => r.chainId === SEPOLIA && nameKey(r.name) === nameKey(person) && isAddress(r.address, { strict: false }));
      if (same.length !== 1) return null;
      return { name: same[0]!.name, address: getAddress(same[0]!.address) };
    } catch {
      return null;
    }
  }

  /** Adds the memory's problem (if any) to the response's skipped list, and its effective options. */
  stamp(response: HarnessResponse): HarnessResponse {
    const skipped = this.problem && !response.audit.skippedChecks.includes(this.problem) ? [...response.audit.skippedChecks, this.problem] : response.audit.skippedChecks;
    return {
      ...response,
      audit: { ...response.audit, skippedChecks: skipped, config: { ...response.audit.config, pipeline: { ...response.audit.config.pipeline, sessionMemory: { ...this.opts } } } },
    };
  }

  /** New chat: its memory is deleted (cascade). */
  end(sessionId: string): void {
    this.started.delete(sessionId);
    this.turnNo.delete(sessionId);
    this.carried.delete(sessionId);
    this.carriedAsk.delete(sessionId);
    if (this.platform.sessionMemory) void this.platform.sessionMemory.end(sessionId).catch(() => {});
  }
}
