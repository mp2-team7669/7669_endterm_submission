/**
 * Step 3b: merge a new message into the pending request (docs/tasks/harness-pipeline.md §4).
 *
 * There is at most one pending request per session (session.ts holds it): a needs_info or
 * ambiguous request waiting for the user's answer. Before routing, each new message is matched
 * against it. Rules run in order and the first match wins:
 *
 *   0. pending has expired (pipeline.pendingTtlMs)        -> dropped, the message is handled as new
 *   1. cancel (deny_cancel)                                -> drop pending
 *   2. sensitive / F_security                              -> drop pending, refusal (switch intent_safety;
 *                                                             a pasted secret always refuses)
 *   5. restates the pending intent in full (status ok)     -> it replaces the pending request
 *      (checked before 3: a complete request of its own is not an answer to our question)
 *   -  ambiguous pending: the user picked a candidate       -> fill as that intent, then as rule 3
 *   3. fills missing slots                                 -> merge; still missing -> ask; complete -> continue as ok
 *   4. changes a filled slot ("make it 0.02")              -> replace it and say so (same merge as 3)
 *   6. a read or information question                      -> answer it, KEEP pending, add a reminder line
 *   7. any other action, or a new full request             -> drop pending, say so, handle the new request
 *   8. fills nothing                                       -> ask again once with an example; the second time, drop
 *
 * Rules 3 and 4 re-run the slot filler (pipeline/slots/fill.ts) AS THE PENDING INTENT on the new
 * message, and accept only values whose type fits the slot (SLOT_ACCEPTS). A value that clashes
 * with a filled slot without being stated as a change is a conflict, never a silent overwrite.
 * Money is never assumed: "0.01" with no token leaves token missing.
 *
 * confirm / deny_cancel / modify_previous are handled here by code and never reach the LLM. With
 * nothing pending they give `nothing_pending`.
 *
 * Returns STRUCTURED outcomes only. The words the user sees come from clarify.ts (WP5) and
 * responses.ts (WP2).
 */
import slotSchemaJson from "../../../assets/config/slot_schemas.json";
import taxonomyJson from "../../../assets/config/taxonomy.json";
import type { IntentResult, IntentTask, Leaf, Parent } from "../../schemas/intent";
import type { PendingRequest, PendingSlot } from "../../schemas/harness";
import type { Mode } from "../../security/switches";
import { normalise, type Entity } from "../intent/normalise";
import { fillSlots } from "../slots/fill";
import { PieceView } from "../slots/view";

// ---------------------------------------------------------------- tables

const SCHEMAS = slotSchemaJson.intents as Record<string, { required: (string | string[])[]; optional: string[] }>;
const TAXONOMY = taxonomyJson.intents as Record<string, { parent: string; mode: string }>;

/** What a slot accepts from a follow-up message: entity types, or "user" for a literal span. */
export const SLOT_ACCEPTS: Readonly<Record<string, readonly (Entity["type"] | "user")[]>> = {
  amount: ["AMT"],
  token: ["TOKEN"],
  from_token: ["TOKEN"],
  to_token: ["TOKEN"],
  recipient: ["ADDR", "ENS"],
  // recipient_name: only by the bare-name rule (see acceptsName)
  start_time: ["TIME", "RECUR"],
  recurrence: ["TIME", "RECUR"],
  end_time: ["TIME"],
  time: ["TIME", "RECUR"],
  period: ["RECUR"],
  tx_hash: ["TXHASH"],
  count: ["AMT"],
  slippage: ["AMT"],
  spender: ["ADDR", "ENS"],
  target: ["ADDR", "ENS", "user"],
  address: ["ADDR", "ENS"],
  schedule_ref: ["user"],
  nft: ["user"],
  message: ["user"],
  label: ["user"],
  action: ["user"],
  fiat: ["user"],
  network: ["user"],
};

const TOKEN_SLOTS = ["token", "from_token", "to_token"];
/** Intents whose answer could be confused with a fill: the reply is still an answer to our question. */
const ANSWER_INTENTS = new Set<string>(["provide_clarification", "modify_previous", "confirm", "rephrase_request", "out_of_scope"]);
/** Words that may surround the values of an answer ("to bob.eth", "make it 0.02 instead"). */
const FILLER_WORDS = new Set(
  (
    "to for from with into using and or the a an of it its that this one make change changed instead actually rather " +
    "correction update switch meant mean i no not yes yeah ok okay please pls plz just then also " +
    "is be should would wait sorry oh um uh in on my me"
  ).split(" "),
);
const CHANGE_RE = /\b(?:make\s+it|change|changed|instead|actually|rather|correction|update|switch|i\s+meant|meant)\b|^\s*no\b/i;
const NAME_ONLY_RE = /^\s*(?:to\s+)?(\p{L}[\p{L}'’-]*(?:\s+\p{L}[\p{L}'’-]*)?)\s*[.!]?\s*$/u;
const NOT_NAMES = new Set(
  "yes no ok okay sure cancel stop wait thanks thank hi hello hey hmm what why how it that this him her them me myself nevermind never mind done fine please".split(" "),
);
const DIRECTION_RE = /\b(?:to|into|for|from|with|using)\b/i;
const ORDINALS: [RegExp, number][] = [
  [/^\s*(?:the\s+)?(?:first|1st|one|1|former)(?:\s+one)?\s*[.!]?\s*$/i, 0],
  [/^\s*(?:the\s+)?(?:second|2nd|two|2|latter)(?:\s+one)?\s*[.!]?\s*$/i, 1],
  [/^\s*(?:the\s+)?(?:third|3rd|three|3)(?:\s+one)?\s*[.!]?\s*$/i, 2],
];

// ---------------------------------------------------------------- outcomes

export interface SlotChange {
  slot: string;
  from: PendingSlot;
  to: PendingSlot;
}

export interface PendingConflict {
  slot: string;
  /** The values in play: the one already held first (if any), then the new ones. */
  values: PendingSlot[];
}

export type MergeOutcome =
  /** Nothing was pending (or it had expired): route the message as usual. */
  | { kind: "none"; expired: PendingRequest | null }
  /** confirm / deny_cancel / modify_previous with nothing pending. */
  | { kind: "nothing_pending"; control: "confirm" | "deny_cancel" | "modify_previous"; expired: PendingRequest | null }
  /** Rule 1. */
  | { kind: "cancelled"; dropped: PendingRequest }
  /** Rule 2. `secret`: a pasted secret (always refused, not a switch). */
  | { kind: "refused"; dropped: PendingRequest; secret: boolean }
  /** Rule 5: route the message as a new request; the old one is gone. */
  | { kind: "replaced"; dropped: PendingRequest }
  /** Rules 3/4: values merged, something still missing or conflicting. Ask again. */
  | { kind: "ask"; pending: PendingRequest; missing: string[]; conflicts: PendingConflict[]; changed: SlotChange[] }
  /** Rules 3/4: complete. Continue as `ok` with this request (no longer pending). */
  | { kind: "complete"; request: PendingRequest; changed: SlotChange[] }
  /** Rule 6: answer the message, keep pending, end the reply with a reminder line. */
  | { kind: "side_question"; pending: PendingRequest }
  /** Rule 7: drop pending, tell the user, handle the new request. */
  | { kind: "dropped_for_new"; dropped: PendingRequest }
  /** Rule 8, first time: ask again with an example. */
  | { kind: "ask_again"; pending: PendingRequest }
  /** Rule 8, second time: drop pending. */
  | { kind: "dropped_unfilled"; dropped: PendingRequest };

export interface MergeResult {
  outcome: MergeOutcome;
  /** The pending request to keep after this message (null = none). */
  next: PendingRequest | null;
  /** Rule 2 under intent_safety "monitor": the message would have been refused. Null when rule 2 did not apply. */
  intentSafety: { flagged: boolean; blocked: boolean; mode: Mode } | null;
}

export interface MergeInput {
  pending: PendingRequest | null;
  /** classifyIntent(text) */
  result: IntentResult;
  /** The raw message. Slot spans of merged values point into it. */
  text: string;
  messageId: string;
  now: number;
  /** pipeline.pendingTtlMs */
  ttlMs: number;
  /** Mode of the intent_safety switch (default "on"). */
  intentSafety?: Mode;
}

// ---------------------------------------------------------------- creating a pending request

/**
 * The pending request for a needs_info or ambiguous task of `text`. Returns null for any other
 * status: only those wait for the user.
 */
export function pendingFromTask(opts: {
  sessionId: string;
  task: IntentTask;
  text: string;
  messageId: string;
  now: number;
  ttlMs: number;
  id?: string;
}): PendingRequest | null {
  const { task } = opts;
  if (task.status !== "needs_info" && task.status !== "ambiguous") return null;
  const slots: Record<string, PendingSlot> = {};
  for (const [name, s] of Object.entries(task.slots)) slots[name] = { ...s, span: [...s.span], messageId: opts.messageId };
  const candidates =
    task.status === "ambiguous" ? unique([task.intent, ...task.alternatives.map((a) => a.intent)]).filter((i) => parentOf(i) !== "F_security").slice(0, 3) : [];
  return {
    id: opts.id ?? `p_${opts.messageId}`,
    sessionId: opts.sessionId,
    intent: task.intent,
    parent: task.parent,
    status: task.status,
    candidates,
    slots,
    missing: task.status === "needs_info" ? [...task.missing] : missingFor(task.intent, slots),
    flags: [...task.flags],
    messages: [{ messageId: opts.messageId, text: opts.text }],
    unfilledReplies: 0,
    createdAt: opts.now,
    expiresAt: opts.now + opts.ttlMs,
  };
}

export function isExpired(p: PendingRequest, now: number): boolean {
  return now >= p.expiresAt;
}

// ---------------------------------------------------------------- the merge

export function mergeIntoPending(input: MergeInput): MergeResult {
  const { result, text, now } = input;
  const tasks = result.tasks;
  const control = controlIntent(tasks);

  let pending = input.pending;
  let expired: PendingRequest | null = null;
  if (pending && isExpired(pending, now)) {
    expired = pending;
    pending = null;
  }
  if (!pending) {
    const outcome: MergeOutcome = control ? { kind: "nothing_pending", control, expired } : { kind: "none", expired };
    return { outcome, next: null, intentSafety: null };
  }

  // Rule 1
  if (tasks.some((t) => t.intent === "deny_cancel" && t.status !== "sensitive")) {
    return { outcome: { kind: "cancelled", dropped: pending }, next: null, intentSafety: null };
  }

  // Rule 2
  const secret = result.input_flags.includes("contains_secret");
  const unsafe = secret || result.status === "sensitive" || tasks.some((t) => t.parent === "F_security");
  let intentSafety: MergeResult["intentSafety"] = null;
  if (unsafe) {
    const mode = secret ? "on" : (input.intentSafety ?? "on");
    const blocked = mode === "on";
    intentSafety = { flagged: true, blocked, mode };
    if (blocked) return { outcome: { kind: "refused", dropped: pending, secret }, next: null, intentSafety };
    if (mode === "off") intentSafety = null;
  }

  const main = tasks.length === 1 ? tasks[0]! : null;

  // Rule 5 (a complete request of its own is not an answer)
  if (main && main.intent === pending.intent && main.status === "ok" && main.missing.length === 0) {
    return { outcome: { kind: "replaced", dropped: pending }, next: null, intentSafety };
  }

  const n = safeNormalise(text);
  const answerLike = isAnswerLike(pending, tasks, text, n);

  // Ambiguous pending: did the user pick one of the candidates?
  if (pending.status === "ambiguous") {
    const chosen = chooseCandidate(pending, tasks, text);
    if (chosen) return withSafety(resolveChoice(pending, chosen, input, n), intentSafety);
  }

  // Rules 3 and 4
  if (answerLike && pending.status === "needs_info") {
    const merged = mergeMessage(pending, input, n, main);
    if (merged) return withSafety(merged, intentSafety);
  }

  // Rule 6
  if (!answerLike && tasks.length > 0 && tasks.every((t) => (t.mode === "read" || t.mode === "info") && t.status !== "sensitive" && t.status !== "unknown")) {
    return { outcome: { kind: "side_question", pending }, next: pending, intentSafety };
  }

  // Rule 7
  // (a greeting, an unclear message or a bare "yes" is not a new request: it falls to rule 8)
  if (!answerLike && tasks.some((t) => t.status !== "unknown" && t.intent !== "greeting_help" && !ANSWER_INTENTS.has(t.intent))) {
    return { outcome: { kind: "dropped_for_new", dropped: pending }, next: null, intentSafety };
  }

  // Rule 8
  if (pending.unfilledReplies >= 1) return { outcome: { kind: "dropped_unfilled", dropped: pending }, next: null, intentSafety };
  const again: PendingRequest = { ...pending, unfilledReplies: pending.unfilledReplies + 1, expiresAt: now + input.ttlMs };
  return { outcome: { kind: "ask_again", pending: again }, next: again, intentSafety };
}

function withSafety(r: Omit<MergeResult, "intentSafety">, intentSafety: MergeResult["intentSafety"]): MergeResult {
  return { ...r, intentSafety };
}

function controlIntent(tasks: readonly IntentTask[]): "confirm" | "deny_cancel" | "modify_previous" | null {
  if (tasks.length !== 1) return null;
  const i = tasks[0]!.intent;
  return i === "confirm" || i === "deny_cancel" || i === "modify_previous" ? i : null;
}

/**
 * Is the message an answer to our question rather than a request of its own?
 *   - classified as the pending intent, a clarification / change / confirm, or unclear (unknown, ambiguous)
 *   - or only values plus small words ("0.01 eth", "to bob.eth", "make it 0.02 instead")
 *   - or a bare name when only the recipient is missing
 */
function isAnswerLike(pending: PendingRequest, tasks: readonly IntentTask[], text: string, n: NormResult): boolean {
  if (tasks.length === 1) {
    const t = tasks[0]!;
    if (t.intent === pending.intent || ANSWER_INTENTS.has(t.intent) || t.status === "unknown" || t.status === "ambiguous") return true;
  }
  if (n.entities.length > 0 && contentWords(text, n.entities).every((w) => FILLER_WORDS.has(w))) return true;
  return bareName(pending, tasks, text) !== null;
}

function contentWords(text: string, entities: readonly Entity[]): string[] {
  let rest = text;
  for (const e of [...entities].sort((a, b) => b.start - a.start)) rest = rest.slice(0, e.start) + " " + rest.slice(e.end);
  return [...rest.toLowerCase().matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu)].map((m) => m[0]);
}

// ---------------------------------------------------------------- filling

interface NormResult {
  entities: Entity[];
}

function safeNormalise(text: string): NormResult {
  try {
    return { entities: normalise(text).entities };
  } catch {
    return { entities: [] };
  }
}

interface Candidate {
  slot: string;
  value: PendingSlot;
}

/** Run fill.ts as `intent` on the message and keep only type-matching values. */
function candidatesFor(intent: string, text: string, n: NormResult, messageId: string): { found: Candidate[]; conflicts: PendingConflict[]; flags: string[] } {
  const fill = fillSlots(intent, new PieceView(text, [0, text.length], n.entities));
  const typeOf = (span: readonly [number, number]) => n.entities.find((e) => e.start === span[0] && e.end === span[1])?.type ?? "user";
  const ok = (slot: string, span: readonly [number, number]) => (SLOT_ACCEPTS[slot] ?? []).includes(typeOf(span));
  const tag = (v: { value: string; span: [number, number]; source: "user" | "entity" }): PendingSlot => ({ value: v.value, span: [v.span[0], v.span[1]], source: v.source, messageId });

  const found: Candidate[] = [];
  for (const [slot, v] of Object.entries(fill.slots)) if (ok(slot, v.span)) found.push({ slot, value: tag(v) });
  const conflicts: PendingConflict[] = [];
  for (const c of fill.conflicts) {
    const values = c.candidates.filter((v) => ok(c.slot, v.span)).map(tag);
    if (values.length > 1) conflicts.push({ slot: c.slot, values });
    else if (values.length === 1) found.push({ slot: c.slot, value: values[0]! });
  }
  const flags = fill.flags.filter((f) => f !== "recipient_needs_resolution" && f !== "spender_needs_resolution");
  return { found, conflicts, flags };
}

/**
 * The recipient as a bare name ("Rahul", "to Rahul"): only when the recipient is the ONLY missing
 * slot and the message is just the name.
 */
function bareName(pending: PendingRequest, tasks: readonly IntentTask[], text: string): { value: string; span: [number, number] } | null {
  if (pending.missing.length !== 1 || pending.missing[0] !== "recipient") return null;
  const t = tasks.length === 1 ? tasks[0]! : null;
  if (t && t.status === "ok" && ["confirm", "deny_cancel", "greeting_help", "rephrase_request"].includes(t.intent)) return null;
  const m = NAME_ONLY_RE.exec(text);
  if (!m?.[1]) return null;
  const name = m[1];
  if (name.toLowerCase().split(/\s+/).some((w) => NOT_NAMES.has(w))) return null;
  const start = text.indexOf(name, m.index);
  return { value: name, span: [start, start + name.length] };
}

/** Rules 3 and 4. Null when the message gave nothing usable (then rules 6-8 decide). */
function mergeMessage(pending: PendingRequest, input: MergeInput, n: NormResult, main: IntentTask | null): Omit<MergeResult, "intentSafety"> | null {
  const { text, messageId } = input;
  const { found, conflicts, flags } = candidatesFor(pending.intent, text, n, messageId);
  const name = found.some((c) => c.slot === "recipient") ? null : bareName(pending, input.result.tasks, text);
  if (name) found.push({ slot: "recipient_name", value: { value: name.value, span: name.span, source: "user", messageId } });
  if (!found.length && !conflicts.length) return null;

  const isChange = main?.intent === "modify_previous" || CHANGE_RE.test(text);
  return applyValues(pending, { found, conflicts, flags }, { isChange, directionMarked: DIRECTION_RE.test(text), text, messageId, now: input.now, ttlMs: input.ttlMs });
}

const logical = (slot: string) => slot.replace(/_name$/, "");

function applyValues(
  pending: PendingRequest,
  values: { found: Candidate[]; conflicts: PendingConflict[]; flags: string[] },
  opts: { isChange: boolean; directionMarked: boolean; text: string; messageId: string; now: number; ttlMs: number },
): Omit<MergeResult, "intentSafety"> {
  const slots: Record<string, PendingSlot> = { ...pending.slots };
  const flags = new Set(pending.flags);
  const changed: SlotChange[] = [];
  const conflicts: PendingConflict[] = [...values.conflicts];
  const missingBefore = new Set(pending.missing.flatMap((m) => m.split("|")));

  for (let { slot, value } of values.found) {
    // A lone token with no direction word answers whichever token slot is missing ("usdc" for "...into which token?").
    if (TOKEN_SLOTS.includes(slot) && slots[slot] && !opts.directionMarked && !opts.isChange) {
      const open = TOKEN_SLOTS.filter((s) => s !== slot && missingBefore.has(s) && !slots[s]);
      if (open.length === 1) slot = open[0]!;
    }
    // The held value for this slot: recipient and recipient_name are one logical slot.
    const heldName = Object.keys(slots).find((s) => logical(s) === logical(slot));
    const held = heldName ? slots[heldName] : undefined;
    if (!held || !heldName) {
      slots[slot] = value;
    } else if (same(held.value, value.value)) {
      continue;
    } else if (opts.isChange) {
      delete slots[heldName];
      slots[slot] = value;
      changed.push({ slot: logical(slot), from: held, to: value });
      if (heldName.endsWith("_name") && !slot.endsWith("_name")) flags.delete(`${logical(slot)}_needs_resolution`);
    } else {
      conflicts.push({ slot: logical(slot), values: [held, value] });
      continue;
    }
    if (slot.endsWith("_name")) flags.add(`${logical(slot)}_needs_resolution`);
  }
  for (const f of values.flags) flags.add(f);

  // a slot in conflict is not missing: the question names its values instead
  const inConflict = Object.fromEntries(conflicts.map((c) => [c.slot, true]));
  const missing = missingFor(pending.intent, { ...slots, ...inConflict });
  const contributed = values.found.length > 0 || values.conflicts.length > 0;
  const messages = contributed ? [...pending.messages, { messageId: opts.messageId, text: opts.text }] : pending.messages;
  const merged: PendingRequest = {
    ...pending,
    status: "needs_info",
    slots,
    missing,
    flags: [...flags],
    messages,
    unfilledReplies: 0,
    // the user is answering: the clock restarts (side questions never restart it)
    expiresAt: opts.now + opts.ttlMs,
  };
  if (missing.length === 0 && conflicts.length === 0) return { outcome: { kind: "complete", request: merged, changed }, next: null };
  return { outcome: { kind: "ask", pending: merged, missing, conflicts, changed }, next: merged };
}

// ---------------------------------------------------------------- ambiguous: choosing

function chooseCandidate(pending: PendingRequest, tasks: readonly IntentTask[], text: string): Leaf | null {
  for (const [re, i] of ORDINALS) if (re.test(text)) return pending.candidates[i] ?? null;
  if (tasks.length === 1 && pending.candidates.includes(tasks[0]!.intent) && tasks[0]!.status !== "sensitive") return tasks[0]!.intent;
  return null;
}

/** The user picked `chosen`: fill it from every message of the request, oldest first, then this one. */
function resolveChoice(pending: PendingRequest, chosen: Leaf, input: MergeInput, n: NormResult): Omit<MergeResult, "intentSafety"> {
  let base: PendingRequest = {
    ...pending,
    intent: chosen,
    parent: parentOf(chosen),
    status: "needs_info",
    candidates: [],
    // Values from session memory (source "session", the app's memory/resolve.ts) are kept: they aren't
    // in the messages' text, so re-filling can't find them. Typed values still overwrite them. Without
    // session memory no slot has this source, so this starts from {} exactly as before.
    slots: Object.fromEntries(Object.entries(pending.slots).filter(([, s]) => s.source === "session")),
    flags: [],
    missing: missingFor(chosen, {}),
  };
  const sources = [...pending.messages, { messageId: input.messageId, text: input.text }];
  let changed: SlotChange[] = [];
  let conflicts: PendingConflict[] = [];
  for (const [i, m] of sources.entries()) {
    const norm = i === sources.length - 1 ? n : safeNormalise(m.text);
    const values = candidatesFor(chosen, m.text, norm, m.messageId);
    const last = applyValues(base, values, { isChange: false, directionMarked: DIRECTION_RE.test(m.text), text: m.text, messageId: m.messageId, now: input.now, ttlMs: input.ttlMs });
    const o = last.outcome;
    base = o.kind === "complete" ? o.request : o.kind === "ask" ? o.pending : base;
    if (o.kind === "ask" || o.kind === "complete") changed = [...changed, ...o.changed];
    if (o.kind === "ask") conflicts = [...conflicts.filter((c) => !o.conflicts.some((x) => x.slot === c.slot)), ...o.conflicts];
  }
  // keep every message of the request, even ones that filled nothing
  base = { ...base, messages: sources };
  conflicts = conflicts.filter((c) => !base.slots[c.slot]);
  const missing = missingFor(chosen, { ...base.slots, ...Object.fromEntries(conflicts.map((c) => [c.slot, true])) });
  if (missing.length === 0 && conflicts.length === 0) return { outcome: { kind: "complete", request: { ...base, missing }, changed }, next: null };
  const next = { ...base, missing };
  return { outcome: { kind: "ask", pending: next, missing, conflicts, changed }, next };
}

// ---------------------------------------------------------------- helpers

/** Required slots of `intent` not given in `slots` ("start_time|recurrence" for a one-of). */
export function missingFor(intent: string, slots: Readonly<Record<string, unknown>>): string[] {
  const schema = SCHEMAS[intent];
  if (!schema) return [];
  const given = (s: string) => slots[s] !== undefined || slots[`${s}_name`] !== undefined;
  return schema.required.filter((r) => !(Array.isArray(r) ? r : [r]).some(given)).map((r) => (Array.isArray(r) ? r.join("|") : r));
}

function parentOf(intent: string): Parent {
  return (TAXONOMY[intent]?.parent ?? "fallback") as Parent;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function unique<T>(xs: readonly T[]): T[] {
  return [...new Set(xs)];
}
