/**
 * Resolving references from session memory (docs/tasks/app-wiring-and-memory.md §5.3, rule A).
 * Runs right after classifyIntent (the app passes it as the pipeline's `classify`), so it is part of
 * slot completion, before the pending-request merge. It never overrides a value typed in the current
 * message, and never resolves an amount.
 *
 * Rule A, per kind (person, address, token):
 *   candidates = the distinct values the user gave in the window (persons by nameKey);
 *   0 → nothing (the slot stays missing); 1 → it; several → the immediately previous turn's, if that
 *   turn gave exactly one; otherwise ask, offering the 3 most recent. "them" / "unko" with several → ask.
 *
 * A person with an address linked to them in this session fills `recipient` with that address (session
 * memory beats the address book, §3); otherwise their name fills `recipient_name`, which the address
 * book resolves as usual. With an address typed in the message, a person reference only labels it
 * (user decision 2026-11-24): full rule A, but where rule A would ask, there's no label and no question.
 *
 * Amounts are never resolved from memory: DECISION(repeat-amount) ("send the same amount again" asks).
 *
 * Resolved slots carry source "session", the reference word's span (so masking shows the model
 * "{{slot.recipient}}" where the user wrote "him") and the turn the value came from.
 */
import { nameKey } from "../../../contacts/nameKey";
import type { SessionMention, SessionTurn } from "../../../platform/types";
import type { IntentResult, IntentTask, Slot } from "../../../schemas/intent";
import { resolveValue } from "../sources";
import { findReferences, isReferenceName, tokenIt, type RefHit, type RefKind } from "./words";

export interface MemorySnapshot {
  turns: readonly SessionTurn[];
  mentions: readonly SessionMention[];
}

export interface Resolution {
  kind: RefKind;
  /** The slot it filled; null for a label only (an address was typed). */
  slot: "recipient" | "recipient_name" | "token" | null;
  /** The value used (address, name or token symbol). */
  value: string;
  /** The person, for a person reference or an address linked to one. */
  person: string | null;
  /** seq of that person's latest mention (for links), and of the value's mention. */
  personSeq: number | null;
  seq: number;
  fromTurn: number;
}

export interface Ask {
  kind: RefKind;
  /** Up to 3, most recent first, as the user wrote them. */
  options: string[];
}

export interface ResolveOutcome {
  result: IntentResult;
  resolutions: Resolution[];
  ask: Ask | null;
}

const RECIPIENT_INTENTS = new Set(["send_crypto", "transfer_nft", "create_schedule", "update_schedule"]);
const TOKEN_INTENTS = new Set(["send_crypto", "create_schedule", "update_schedule", "set_spending_limit", "grant_token_approval"]);
const RESOLVED_STATUSES = new Set(["ok", "needs_info", "ambiguous"]);
const ORDER = ["ok", "needs_info", "ambiguous", "unsupported", "unknown", "sensitive"] as const;

interface Candidate {
  key: string;
  value: string;
  /** Latest mention of it. */
  seq: number;
  turn: number;
}

/** Distinct values of a kind, most recent first. */
function candidates(m: MemorySnapshot, kind: RefKind): Candidate[] {
  const kinds = kind === "address" ? ["address", "ens"] : [kind];
  const keyOf = (v: string) => (kind === "person" ? nameKey(v) : v.toLowerCase());
  const byKey = new Map<string, Candidate>();
  for (const x of [...m.mentions].sort((a, b) => b.seq - a.seq)) {
    if (!kinds.includes(x.kind)) continue;
    const key = keyOf(x.value);
    if (!byKey.has(key)) byKey.set(key, { key, value: x.value, seq: x.seq, turn: x.turn });
  }
  // Only values given within the window's turns (a linked person may come from before it)
  const first = m.turns[0]?.turn;
  return [...byKey.values()].filter((c) => first !== undefined && c.turn >= first);
}

/** Rule A. `null` with options = ask; `null` without = nothing to use. */
function pick(m: MemorySnapshot, kind: RefKind, plural: boolean): { chosen: Candidate | null; options: string[] } {
  const all = candidates(m, kind);
  if (all.length === 0) return { chosen: null, options: [] };
  if (all.length === 1) return { chosen: all[0]!, options: [] };
  if (!plural) {
    const prev = m.turns.at(-1)?.turn;
    const inPrev = prev === undefined ? [] : all.filter((c) => m.mentions.some((x) => x.turn === prev && sameKey(kind, x, c)));
    if (inPrev.length === 1) return { chosen: inPrev[0]!, options: [] };
  }
  return { chosen: null, options: all.slice(0, 3).map((c) => c.value) };
}

function sameKey(kind: RefKind, x: SessionMention, c: Candidate): boolean {
  const kinds = kind === "address" ? ["address", "ens"] : [kind];
  if (!kinds.includes(x.kind)) return false;
  return kind === "person" ? nameKey(x.value) === c.key : x.value.toLowerCase() === c.key;
}

/** The latest address / ENS linked to this person (by any of their mentions), if any. */
function linkedAddress(m: MemorySnapshot, person: Candidate): SessionMention | null {
  const seqs = new Set(m.mentions.filter((x) => x.kind === "person" && nameKey(x.value) === person.key).map((x) => x.seq));
  return [...m.mentions].sort((a, b) => b.seq - a.seq).find((x) => (x.kind === "address" || x.kind === "ens") && x.linkedTo !== null && seqs.has(x.linkedTo)) ?? null;
}

/** The person an address / ENS is linked to, if any. */
function personOf(m: MemorySnapshot, mention: Candidate): SessionMention | null {
  const x = m.mentions.find((y) => y.seq === mention.seq);
  if (!x || x.linkedTo === null) return null;
  return m.mentions.find((y) => y.seq === x.linkedTo && y.kind === "person") ?? null;
}

const within = (h: RefHit, t: IntentTask) => h.start >= t.span[0] && h.end <= t.span[1];
const session = (value: string, h: RefHit, fromTurn: number): Slot => ({ value, span: [h.start, h.end], source: "session", fromTurn });
const isConflict = (t: IntentTask) => typeof t.clarify === "string" && t.clarify.startsWith("I found ");

function resolveTask(raw: string, task: IntentTask, m: MemorySnapshot, out: Resolution[], asks: Ask[]): IntentTask {
  if (!RESOLVED_STATUSES.has(task.status)) return task;
  const refs = findReferences(raw).filter((h) => within(h, task));
  const slots: Record<string, Slot> = { ...task.slots };
  let missing = [...task.missing];
  let flags = [...task.flags];
  const before = missing.length;

  // A "name" that is really a reference word ("send 5 usdc to that address" → recipient_name "address")
  const nm = slots.recipient_name;
  if (nm && nm.source !== "session" && isReferenceName(nm.value)) {
    delete slots.recipient_name;
    flags = flags.filter((f) => f !== "recipient_needs_resolution");
    if (!slots.recipient && !missing.includes("recipient")) missing.push("recipient");
  }

  // An ambiguous task counts as a send if any alternative is one: its slots ride along in the
  // pending request and apply once the user picks (user decision 2026-11-24).
  const intents = [task.intent, ...task.alternatives.map((a) => a.intent)];
  if (intents.some((i) => RECIPIENT_INTENTS.has(i))) {
    const typedAddress = slots.recipient && slots.recipient.source !== "session" ? slots.recipient : null;
    const named = slots.recipient_name && slots.recipient_name.source !== "session";
    const personRef = refs.find((h) => h.kind === "person");
    const addressRef = refs.find((h) => h.kind === "address");

    if (personRef) {
      const { chosen, options } = pick(m, "person", personRef.plural);
      const linked = chosen ? linkedAddress(m, chosen) : null;
      // §3 (sources.ts): a recipient typed now wins; else this chat's value. The address book is
      // consulted by the turn for a name, and a disagreement is shown by the app (appMemory.ts).
      const current = typedAddress?.value ?? (named ? slots.recipient_name!.value : null);
      const v = resolveValue({ current, session: linked?.value ?? chosen?.value ?? null });
      if (v.source === "current") {
        // A typed address is only labelled with the person (full rule A, never a question).
        if (typedAddress && chosen) out.push({ kind: "person", slot: null, value: typedAddress.value, person: chosen.value, personSeq: chosen.seq, seq: chosen.seq, fromTurn: chosen.turn });
      } else if (v.source === "session" && chosen) {
        if (linked) {
          slots.recipient = session(linked.value, personRef, linked.turn);
          delete slots.recipient_name;
          flags = flags.filter((f) => f !== "recipient_needs_resolution");
          out.push({ kind: "person", slot: "recipient", value: linked.value, person: chosen.value, personSeq: chosen.seq, seq: linked.seq, fromTurn: linked.turn });
        } else {
          slots.recipient_name = session(chosen.value, personRef, chosen.turn);
          if (!flags.includes("recipient_needs_resolution")) flags.push("recipient_needs_resolution");
          out.push({ kind: "person", slot: "recipient_name", value: chosen.value, person: chosen.value, personSeq: chosen.seq, seq: chosen.seq, fromTurn: chosen.turn });
        }
        missing = missing.filter((x) => x !== "recipient");
      } else if (options.length) {
        asks.push({ kind: "person", options });
      }
    } else if (!typedAddress && !named && addressRef) {
      const { chosen, options } = pick(m, "address", false);
      if (chosen) {
        const owner = personOf(m, chosen);
        slots.recipient = session(chosen.value, addressRef, chosen.turn);
        missing = missing.filter((x) => x !== "recipient");
        out.push({ kind: "address", slot: "recipient", value: chosen.value, person: owner?.value ?? null, personSeq: owner?.seq ?? null, seq: chosen.seq, fromTurn: chosen.turn });
      } else if (options.length) {
        asks.push({ kind: "address", options });
      }
    }
  }

  if (intents.some((i) => TOKEN_INTENTS.has(i)) && !slots.token) {
    const tokenRef = refs.find((h) => h.kind === "token") ?? (missing.includes("token") ? tokenIt(raw).find((h) => within(h, task)) : undefined);
    if (tokenRef) {
      const { chosen, options } = pick(m, "token", false);
      if (chosen) {
        slots.token = session(chosen.value, tokenRef, chosen.turn);
        missing = missing.filter((x) => x !== "token");
        out.push({ kind: "token", slot: "token", value: chosen.value, person: null, personSeq: null, seq: chosen.seq, fromTurn: chosen.turn });
      } else if (options.length) {
        asks.push({ kind: "token", options });
      }
    }
  }

  let status = task.status;
  let clarify = task.clarify;
  if (status === "needs_info" && before > 0 && missing.length === 0 && !isConflict(task)) {
    status = "ok";
    clarify = null;
  }
  if (status === "ok" && missing.length > 0) status = "needs_info";
  const same =
    status === task.status &&
    clarify === task.clarify &&
    JSON.stringify(slots) === JSON.stringify(task.slots) &&
    JSON.stringify(missing) === JSON.stringify(task.missing) &&
    JSON.stringify(flags) === JSON.stringify(task.flags);
  return same ? task : { ...task, slots, missing, flags, status, clarify };
}

/** Applies rule A to every task. With an empty memory it returns the result unchanged. */
export function resolveReferences(raw: string, result: IntentResult, memory: MemorySnapshot): ResolveOutcome {
  if (!memory.turns.length && !memory.mentions.length) {
    // Still undo a reference word taken as a name: it must not be looked up in the address book.
    const tasks = result.tasks.map((t) => resolveTask(raw, t, { turns: [], mentions: [] }, [], []));
    return { result: withTasks(result, tasks), resolutions: [], ask: null };
  }
  const resolutions: Resolution[] = [];
  const asks: Ask[] = [];
  const tasks = result.tasks.map((t) => resolveTask(raw, t, memory, resolutions, asks));
  return { result: withTasks(result, tasks), resolutions, ask: asks[0] ?? null };
}

function withTasks(result: IntentResult, tasks: IntentTask[]): IntentResult {
  if (tasks.every((t, i) => t === result.tasks[i])) return result;
  const worst = tasks.reduce((w, t) => Math.max(w, ORDER.indexOf(t.status as (typeof ORDER)[number])), 0);
  const status = tasks.length ? ORDER[worst]! : result.status;
  return { ...result, tasks, status: status as IntentResult["status"] };
}
