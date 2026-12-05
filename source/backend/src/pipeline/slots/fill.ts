/**
 * Slot filling (intent layer, after classification): one schema per intent in
 * backend/assets/config/slot_schemas.json.
 *
 * Values come ONLY from the normaliser's entities (<AMT> <TOKEN> <ADDR> <ENS> <TXHASH> <TIME>
 * <RECUR>) or from literal spans of the user's text (a name after "to", a schedule's name, a
 * reminder's message). Nothing is defaulted: a money slot the user didn't give stays missing,
 * and the task asks one short question. Two candidates for one slot is a conflict, and the
 * question names both.
 */
import { z } from "zod";
import schemaJson from "../../../assets/config/slot_schemas.json";
import { PieceView, type Span } from "./view";

// ---------------------------------------------------------------- schema

const Required = z.union([z.string(), z.array(z.string()).min(2)]);
const SlotSchemas = z.object({
  intents: z.record(z.string(), z.object({ required: z.array(Required), optional: z.array(z.string()) })),
  questions: z.record(z.string(), z.record(z.string(), z.string())),
  conflict: z.string(),
  labels: z.record(z.string(), z.string()),
  words: z.object({
    determiners: z.array(z.string()),
    pronouns: z.array(z.string()),
    generic_refs: z.array(z.string()),
    phrase_stops: z.array(z.string()),
    networks: z.array(z.string()),
    fiat: z.record(z.string(), z.string()),
    count_units: z.array(z.string()),
    end_markers: z.array(z.string()),
    unlimited: z.array(z.string()),
    add_actions: z.array(z.string()),
    remove_actions: z.array(z.string()),
    swap_receive_verbs: z.array(z.string()),
    reminder_markers: z.array(z.string()),
    label_markers: z.array(z.string()),
  }),
});
const SCHEMA = SlotSchemas.parse(schemaJson);
const key = (r: string | string[]) => (Array.isArray(r) ? r.join("|") : r);
for (const [intent, s] of Object.entries(SCHEMA.intents)) {
  for (const r of s.required) {
    if (!SCHEMA.questions[key(r)]?.default) throw new Error(`slot_schemas.json: no question for ${key(r)} (${intent})`);
  }
}
const W = SCHEMA.words;
const set = (xs: readonly string[]) => new Set(xs);
const DETERMINERS = set(W.determiners);
const VAGUE = set([...W.pronouns, ...W.generic_refs, ...W.determiners]);
const PHRASE_STOPS = set(W.phrase_stops);
const SOFT_STOPS = set(["please", "pls", "plz", "now", "today", "thanks", "thx"]);

export const SLOT_INTENTS: readonly string[] = Object.keys(SCHEMA.intents);

// ---------------------------------------------------------------- results

export interface SlotValue {
  value: string;
  /** UTF-16 offsets into the text the task came from */
  span: Span;
  /** "entity": a normaliser entity; "user": a literal span of the user's words */
  source: "user" | "entity";
}

export interface SlotConflict {
  slot: string;
  candidates: SlotValue[];
}

export interface SlotFill {
  slots: Record<string, SlotValue>;
  /** required slots nobody gave; a one-of requirement reads "start_time|recurrence" */
  missing: string[];
  conflicts: SlotConflict[];
  flags: string[];
  /** one short question when something is missing or conflicting, else null */
  clarify: string | null;
}

// ---------------------------------------------------------------- collecting candidates

class Collector {
  readonly cands = new Map<string, SlotValue[]>();
  readonly flags = new Set<string>();
  constructor(readonly view: PieceView) {}

  entity(slot: string, i: number): void {
    const e = this.view.entityAt(i);
    if (e) this.push(slot, { value: e.value, span: [e.start, e.end], source: "entity" });
  }

  user(slot: string, start: number, end: number, value?: string): void {
    this.push(slot, { value: value ?? this.view.raw(start, end), span: [start, end], source: "user" });
  }

  has(slot: string): boolean {
    return (this.cands.get(slot)?.length ?? 0) > 0;
  }

  private push(slot: string, v: SlotValue): void {
    const list = this.cands.get(slot) ?? [];
    list.push(v);
    this.cands.set(slot, list);
  }
}

interface Phrase {
  start: number;
  end: number;
  words: string[];
  /** entities inside the phrase ("weekly" in "weekly payment") */
  entities: number;
}

/**
 * Words (and, if allowed, entities) from item `from` on, after leading determiners, up to a stop
 * word, a disallowed entity, or 8 items.
 */
function phrase(view: PieceView, from: number, stops: ReadonlySet<string>, allowEntities: boolean, stopTypes: ReadonlySet<string> = new Set()): Phrase | null {
  const items = view.items;
  let i = from;
  while (items[i]?.kind === "word" && DETERMINERS.has((items[i] as { lower: string }).lower)) i++;
  let first = -1;
  let last = -1;
  const words: string[] = [];
  let entities = 0;
  for (let n = 0; i < items.length && n < 8; i++, n++) {
    const it = items[i]!;
    if (it.kind === "word") {
      if (stops.has(it.lower)) break;
      words.push(it.lower);
    } else if (!allowEntities || stopTypes.has(it.entity.type)) {
      break;
    } else {
      entities++;
    }
    if (first < 0) first = i;
    last = i;
  }
  if (first < 0) return null;
  return { start: items[first]!.start, end: items[last]!.end, words, entities };
}

/** Only pronouns / determiners / generic words ("it", "the schedule"): says nothing about which one. */
const vague = (p: Phrase) => p.entities === 0 && p.words.every((w) => VAGUE.has(w));
const isPercent = (v: string) => v.includes("%");

/** <AMT> entities that are amounts (not "3 times", not a percentage unless allowed). */
function amountIdx(view: PieceView, allowPercent: boolean): number[] {
  const units = set(W.count_units);
  return view.entities("AMT").filter((i) => {
    const e = view.entityAt(i)!;
    if (units.has(view.wordAfter(i) ?? "")) return false;
    return allowPercent || !isPercent(e.value);
  });
}

/** recipient: an address / ENS (not after "from"), else a name after "to", else "<name> ko". */
function recipient(c: Collector, slot: "recipient" | "spender", markers: readonly string[]): void {
  const v = c.view;
  const addrs = v.entities("ADDR", "ENS").filter((i) => v.wordBefore(i) !== "from");
  for (const i of addrs) c.entity(slot, i);
  if (addrs.length) return;
  for (const t of v.words(markers)) {
    if (v.items[t + 1]?.kind !== "word") continue;
    const p = phrase(v, t + 1, PHRASE_STOPS, false);
    if (p && !vague(p)) {
      c.user(`${slot}_name`, p.start, p.end);
      c.flags.add(`${slot}_needs_resolution`);
      return;
    }
  }
  if (slot === "recipient") {
    for (const k of v.words(["ko"])) {
      // Hinglish postposition: "rahul ko 5 eth bhejo"
      const prev = v.items[k - 1];
      if (prev?.kind === "word" && !VAGUE.has(prev.lower)) {
        c.user("recipient_name", prev.start, prev.end);
        c.flags.add("recipient_needs_resolution");
        return;
      }
    }
  }
}

function tokens(c: Collector, slot = "token"): void {
  for (const i of c.view.entities("TOKEN")) c.entity(slot, i);
}

function times(c: Collector): void {
  const v = c.view;
  const ends = set(W.end_markers);
  for (const i of v.entities("TIME")) c.entity(ends.has(v.wordBefore(i) ?? "") ? "end_time" : "start_time", i);
  for (const i of v.entities("RECUR")) c.entity("recurrence", i);
}

function sendLike(c: Collector, names: boolean): void {
  const v = c.view;
  for (const i of amountIdx(v, true)) c.entity("amount", i);
  tokens(c);
  if (names) recipient(c, "recipient", ["to"]);
  else for (const i of v.entities("ADDR", "ENS").filter((i) => v.wordBefore(i) !== "from")) c.entity("recipient", i);
  const nets = set(W.networks);
  for (const o of v.words(["on"])) {
    const next = v.items[o + 1];
    if (next?.kind === "word" && nets.has(next.lower)) c.user("network", next.start, next.end, next.lower);
  }
  times(c);
  const units = set(W.count_units);
  for (const i of v.entities("AMT")) if (units.has(v.wordAfter(i) ?? "")) c.entity("count", i);
}

const SWAP_VERBS = set(["swap", "convert", "exchange", "trade", "buy", "sell", "get", "purchase", "change"]);

/** Swap direction from prepositions: to / into / for = receive, from / with / using = pay. */
function swap(c: Collector): void {
  const v = c.view;
  const receiveVerbs = set(W.swap_receive_verbs);
  const verb = v.items.find((it) => it.kind === "word" && SWAP_VERBS.has(it.lower));
  const receiving = verb?.kind === "word" && receiveVerbs.has(verb.lower);

  const groups = v.entities("TOKEN").map((t) => {
    const before = v.entityAt(t - 1);
    let amt: number | null = null;
    if (before?.type === "AMT" && !isPercent(before.value)) amt = t - 1;
    else if (v.wordBefore(t) === "of" && v.entityAt(t - 2)?.type === "AMT" && !isPercent(v.entityAt(t - 2)!.value)) amt = t - 2;
    const marker = v.wordBefore(amt ?? t);
    let role: "from" | "to" | null = null;
    if (marker === "to" || marker === "into" || marker === "for") role = receiving && marker === "for" ? "from" : "to";
    else if (marker === "from" || marker === "with" || marker === "using") role = "from";
    return { t, amt, role };
  });
  const unmarked = groups.filter((g) => g.role === null);
  if (unmarked.length === groups.length && groups.length > 1) c.flags.add("swap_direction_assumed");
  for (const g of unmarked) g.role = receiving ? "to" : groups.some((x) => x.role === "from") ? "to" : "from";

  const bound = new Set<number>();
  for (const g of groups) {
    c.entity(g.role === "from" ? "from_token" : "to_token", g.t);
    if (g.amt !== null) {
      bound.add(g.amt);
      c.entity("amount", g.amt);
      if (g.role === "to") c.flags.add("exact_output");
    }
  }
  const loose = amountIdx(v, false).filter((i) => !bound.has(i));
  for (const i of loose) {
    c.entity("amount", i);
    if (!bound.size) c.flags.add("amount_token_assumed");
  }
  for (const i of v.entities("AMT")) if (isPercent(v.entityAt(i)!.value)) c.entity("slippage", i);
}

const SCHEDULE_VERBS = set(["pause", "resume", "cancel", "stop", "update", "change", "edit", "modify", "delete", "remove", "restart", "unpause", "continue", "halt", "end", "terminate", "skip"]);

function scheduleRef(c: Collector, update: boolean): void {
  const v = c.view;
  const verb = v.items.findIndex((it) => it.kind === "word" && SCHEDULE_VERBS.has(it.lower));
  if (verb < 0) return;
  const p = update
    ? phrase(v, verb + 1, PHRASE_STOPS, true, set(["AMT", "TOKEN", "TIME", "ADDR", "ENS"]))
    : phrase(v, verb + 1, SOFT_STOPS, true);
  if (p && !vague(p)) c.user("schedule_ref", p.start, p.end);
}

function action(c: Collector): void {
  const add = set(W.add_actions);
  const remove = set(W.remove_actions);
  for (const it of c.view.items) {
    if (it.kind !== "word") continue;
    if (add.has(it.lower) || remove.has(it.lower)) {
      c.user("action", it.start, it.end, add.has(it.lower) ? "add" : "remove");
      return;
    }
  }
}

const NFT_ID = /#\s*(\d+)\b|\btoken\s*id\s*:?\s*#?(\d+)\b|\bid\s*:?\s*#?(\d+)\b/giu;
const NFT_SKIP = set(["send", "transfer", "give", "move", "gift", "nft", "my", "the", "a", "an", "this", "that"]);

function nft(c: Collector): void {
  const v = c.view;
  const piece = v.raw(v.span[0], v.span[1]);
  for (const m of piece.matchAll(NFT_ID)) {
    const idStart = v.span[0] + m.index;
    const idEnd = idStart + m[0].length;
    // up to 3 words right before the id name the collection
    let start = idStart;
    const before = v.items.filter((it) => it.end <= idStart);
    for (let k = before.length - 1, n = 0; k >= 0 && n < 3; k--, n++) {
      const it = before[k]!;
      if (it.kind !== "word" || NFT_SKIP.has(it.lower) || PHRASE_STOPS.has(it.lower)) break;
      if (v.raw(it.end, start).trim() !== "") break; // only adjacent words
      start = it.start;
    }
    c.user("nft", start, idEnd);
  }
}

function collect(intent: string, view: PieceView): Collector {
  const c = new Collector(view);
  const v = view;
  switch (intent) {
    case "send_crypto":
    case "create_schedule":
      sendLike(c, true);
      break;
    case "update_schedule":
      scheduleRef(c, true);
      sendLike(c, false);
      break;
    case "pause_schedule":
    case "resume_schedule":
    case "cancel_schedule":
      scheduleRef(c, false);
      break;
    case "swap_tokens":
      swap(c);
      break;
    case "transfer_nft":
      nft(c);
      recipient(c, "recipient", ["to"]);
      break;
    case "set_spending_limit":
      for (const i of amountIdx(v, false)) c.entity("amount", i);
      tokens(c);
      for (const i of v.entities("RECUR")) c.entity("period", i);
      break;
    case "grant_token_approval": {
      tokens(c);
      for (const i of amountIdx(v, false)) c.entity("amount", i);
      for (const i of v.words(W.unlimited)) {
        const w = v.items[i]!;
        c.user("amount", w.start, w.end, "unlimited");
        c.flags.add("unlimited_approval");
      }
      recipient(c, "spender", ["for", "to", "let", "allow"]);
      break;
    }
    case "revoke_permission": {
      for (const i of v.entities("ADDR", "ENS")) c.entity("target", i);
      if (!c.has("target")) {
        const verb = v.items.findIndex((it) => it.kind === "word" && ["revoke", "remove", "cancel", "disable", "withdraw", "disconnect", "delete"].includes(it.lower));
        const p = verb >= 0 ? phrase(v, verb + 1, set([...SOFT_STOPS, "for", "on", "from"]), false) : null;
        if (p && !vague(p)) c.user("target", p.start, p.end);
      }
      tokens(c);
      break;
    }
    case "manage_allowed_destinations":
    case "manage_beneficiary": {
      action(c);
      for (const i of v.entities("ADDR", "ENS")) c.entity("address", i);
      for (const m of v.words(W.label_markers)) {
        const p = phrase(v, m + 1, PHRASE_STOPS, false);
        if (p && !vague(p)) {
          c.user("label", p.start, p.end);
          break;
        }
      }
      break;
    }
    case "get_price":
      tokens(c);
      for (const i of v.words(Object.keys(W.fiat))) {
        const w = v.items[i]!;
        if (w.kind === "word") c.user("fiat", w.start, w.end, W.fiat[w.lower]);
      }
      break;
    case "check_tx_status":
      for (const i of v.entities("TXHASH")) c.entity("tx_hash", i);
      break;
    case "set_reminder": {
      for (const i of v.entities("TIME", "RECUR")) c.entity("time", i);
      const remind = v.items.findIndex((it) => it.kind === "word" && /^remind/.test(it.lower));
      const markers = set(W.reminder_markers);
      const m = v.items.findIndex((it, i) => i > remind && it.kind === "word" && markers.has(it.lower));
      if (m >= 0) {
        const p = phrase(v, m + 1, new Set(), true, set(["TIME", "RECUR"]));
        if (p && !vague(p)) c.user("message", p.start, p.end);
      }
      break;
    }
    case "check_balance":
    case "view_token_holdings":
      tokens(c);
      break;
  }
  return c;
}

// ---------------------------------------------------------------- resolve

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five"];
const list = (xs: string[]) => (xs.length <= 2 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

function question(intent: string, missing: string, slots: Record<string, SlotValue>): string {
  const q = SCHEMA.questions[missing]!;
  const template = q[intent] ?? q.default!;
  return template
    .replace(/\{(\w+)\}/g, (_, k: string) => slots[k]?.value ?? "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([?.,])/g, "$1")
    .trim();
}

export function fillSlots(intent: string, view: PieceView): SlotFill {
  const schema = SCHEMA.intents[intent];
  if (!schema) return { slots: {}, missing: [], conflicts: [], flags: [], clarify: null };
  const c = collect(intent, view);

  const known = new Set([...schema.required.flatMap((r) => (Array.isArray(r) ? r : [r])), ...schema.optional]);
  for (const s of ["recipient", "spender"]) if (known.has(s)) known.add(`${s}_name`);

  const slots: Record<string, SlotValue> = {};
  const conflicts: SlotConflict[] = [];
  for (const [slot, values] of c.cands) {
    if (!known.has(slot)) continue;
    const seen = new Map<string, SlotValue>();
    for (const v of values) if (!seen.has(v.value.toLowerCase())) seen.set(v.value.toLowerCase(), v);
    const uniq = [...seen.values()];
    if (uniq.length > 1) conflicts.push({ slot, candidates: uniq });
    else slots[slot] = uniq[0]!;
  }

  const given = (s: string) => slots[s] !== undefined || slots[`${s}_name`] !== undefined || conflicts.some((x) => x.slot === s || x.slot === `${s}_name`);
  const missing = schema.required.filter((r) => !(Array.isArray(r) ? r : [r]).some(given)).map(key);

  const flags = [...c.flags].filter((f) => !f.endsWith("_needs_resolution") || slots[f.replace("_needs_resolution", "_name")]);
  let clarify: string | null = null;
  const conflict = conflicts[0];
  if (conflict) {
    clarify = SCHEMA.conflict
      .replace("{count}", NUMBER_WORDS[conflict.candidates.length] ?? String(conflict.candidates.length))
      .replace("{label}", SCHEMA.labels[conflict.slot.replace(/_name$/, "")] ?? conflict.slot)
      .replace("{list}", list(conflict.candidates.map((v) => view.raw(v.span[0], v.span[1]))));
  } else if (missing[0]) {
    clarify = question(intent, missing[0], slots);
  }
  return { slots, missing, conflicts, flags, clarify };
}
