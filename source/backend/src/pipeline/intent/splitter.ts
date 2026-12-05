/**
 * Task splitter (intent block 1): rule-based, rules in backend/assets/config/splitter.json.
 *
 *   1. Conditional ("if … ", "unless …", "when … then …") -> one task, sequencing "conditional"
 *      (conditional automations are unsupported for now; the caller marks them).
 *   2. Split the prompt on "and then / after that / then / and also / also / and / ; / , ".
 *      "then"-like separators make it "sequential"; the others "independent".
 *   3. Normalise and classify each piece. A piece with no verb but its own details (an amount,
 *      token, address, … : "… and 2 ETH to alice.eth") inherits the previous piece's intent.
 *      A piece with neither ("… balance and history") is merged back into the previous piece,
 *      which is classified again as a whole.
 *   4. Undo the split (one task for the whole prompt) if any classified piece comes out
 *      ambiguous or unknown (low confidence, out of distribution, out of scope).
 *
 * Spans and entity offsets are UTF-16 indices into the text given to planTasks.
 */
import { z } from "zod";
import rulesJson from "../../../assets/config/splitter.json";
import type { Classification } from "./model";
import { normalise, type Entity, type NormaliseResult } from "./normalise";

const SplitterRules = z.object({
  separators: z.object({ sequential: z.array(z.string()).min(1), independent: z.array(z.string()).min(1) }),
  conditional: z.object({ always: z.array(z.string()), with_then: z.array(z.string()), not_after: z.array(z.string()) }),
  verbs: z.array(z.string()).min(1),
});
const RULES = SplitterRules.parse(rulesJson);

export type Sequencing = "single" | "sequential" | "independent" | "conditional";
export type Span = [start: number, end: number];

export interface Piece {
  text: string;
  span: Span;
}

export interface Split {
  pieces: Piece[];
  sequencing: Sequencing;
}

const W = "\\p{L}\\p{N}_";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A phrase as a regex: whole words at word edges, any whitespace between its words. */
const phrase = (p: string) => {
  const body = p.trim().split(/\s+/).map(escape).join("\\s+");
  const startsWord = /^[\p{L}\p{N}_]/u.test(p.trim());
  const endsWord = /[\p{L}\p{N}_]$/u.test(p.trim());
  return `${startsWord ? `(?<![${W}])` : ""}${body}${endsWord ? `(?![${W}])` : ""}`;
};

const SEQUENTIAL = new Set(RULES.separators.sequential.map((s) => s.trim().toLowerCase()));
const ALL_SEPARATORS = [...RULES.separators.sequential, ...RULES.separators.independent].sort((a, b) => b.length - a.length);
// ", " = a comma followed by whitespace, so "1,000" never splits
const SEPARATOR_G = new RegExp(ALL_SEPARATORS.map((s) => (s === ", " ? ",(?=\\s)" : phrase(s))).join("|"), "giu");

const notAfter = RULES.conditional.not_after.map((w) => `(?<!(?<![${W}])${escape(w)}\\s+)`).join("");
const CONDITIONAL_ALWAYS = new RegExp(`${notAfter}(?:${RULES.conditional.always.map(phrase).join("|")})`, "iu");
const CONDITIONAL_WITH_THEN = new RegExp(`(?:${RULES.conditional.with_then.map(phrase).join("|")})[^.?!]*${phrase("then")}`, "iu");
const VERBS = new Set(RULES.verbs);

export function isConditional(text: string): boolean {
  return CONDITIONAL_ALWAYS.test(text) || CONDITIONAL_WITH_THEN.test(text);
}

/** Does a NORMALISED piece contain an action or question word? */
export function hasVerb(normalisedText: string): boolean {
  return normalisedText.split(" ").some((w) => VERBS.has(w));
}

/** Pieces with their spans, separators dropped; no classification. */
export function splitPrompt(text: string): Split {
  const whole: Piece[] = text.trim() ? [{ text: text.trim(), span: trimSpan(text, 0, text.length) }] : [];
  if (isConditional(text)) return { pieces: whole, sequencing: "conditional" };

  const pieces: Piece[] = [];
  let sequential = false;
  let last = 0;
  SEPARATOR_G.lastIndex = 0;
  for (let m = SEPARATOR_G.exec(text); m !== null; m = SEPARATOR_G.exec(text)) {
    if (SEQUENTIAL.has(m[0].toLowerCase().replace(/\s+/g, " "))) sequential = true;
    push(pieces, text, last, m.index);
    last = m.index + m[0].length;
  }
  push(pieces, text, last, text.length);
  // one real piece: that piece, without stray separators around it ("and check balance, and then")
  if (pieces.length <= 1) return { pieces: pieces.length ? pieces : whole, sequencing: "single" };
  return { pieces, sequencing: sequential ? "sequential" : "independent" };
}

function trimSpan(text: string, start: number, end: number): Span {
  while (start < end && /\s/.test(text[start]!)) start++;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  return [start, end];
}

function push(pieces: Piece[], text: string, start: number, end: number): void {
  const [s, e] = trimSpan(text, start, end);
  // a piece needs a letter or digit: "," or "." alone is not a task
  if (e > s && /[\p{L}\p{N}]/u.test(text.slice(s, e))) pieces.push({ text: text.slice(s, e), span: [s, e] });
}

// ---------------------------------------------------------------- planning

export interface PlannedTask {
  order: number;
  text: string;
  span: Span;
  /** normalise(text), with entity offsets moved to the whole prompt */
  normalised: NormaliseResult;
  classification: Classification;
  /** true when the piece had no verb and took the previous piece's intent */
  inherited: boolean;
}

export interface Plan {
  sequencing: Sequencing;
  tasks: PlannedTask[];
  /** the prompt looked like several tasks, but a piece was unclear, so it is classified whole */
  splitUndone: boolean;
  /** more pieces than maxTasks: classified whole instead (bounds the work on long inputs) */
  tooManyTasks: boolean;
}

export const MAX_TASKS = 5;

const UNCLEAR = new Set(["ambiguous", "unknown"]);

function shift(n: NormaliseResult, by: number): NormaliseResult {
  if (by === 0) return n;
  return { ...n, entities: n.entities.map((e: Entity) => ({ ...e, start: e.start + by, end: e.end + by })) };
}

export async function planTasks(
  text: string,
  classify: (normalisedText: string) => Promise<Classification>,
  maxTasks = MAX_TASKS,
): Promise<Plan> {
  const single = async (sequencing: Sequencing, splitUndone: boolean, only?: Piece, tooManyTasks = false): Promise<Plan> => {
    const span = only?.span ?? trimSpan(text, 0, text.length);
    const piece = text.slice(span[0], span[1]);
    const normalised = shift(normalise(piece), span[0]);
    return {
      sequencing,
      splitUndone,
      tooManyTasks,
      tasks: [{ order: 1, text: piece, span, normalised, classification: await classify(normalised.text), inherited: false }],
    };
  };

  const split = splitPrompt(text);
  if (split.sequencing === "conditional") return single("conditional", false);
  if (split.pieces.length <= 1) return single("single", false, split.pieces[0]);
  if (split.pieces.length > maxTasks) return single("single", false, undefined, true);

  const tasks: PlannedTask[] = [];
  for (const piece of split.pieces) {
    const normalised = shift(normalise(piece.text), piece.span[0]);
    const prev = tasks.at(-1);
    if (prev && !hasVerb(normalised.text)) {
      if (normalised.entities.length > 0) {
        // its own details for the same action: "send 1 ETH to bob.eth and 2 ETH to alice.eth"
        tasks.push({ order: tasks.length + 1, text: piece.text, span: piece.span, normalised, classification: prev.classification, inherited: true });
        continue;
      }
      // no verb and no details ("… balance and history", "… and asdf"): part of the previous
      // piece, not a task of its own; classify the two together
      const span: Span = [prev.span[0], piece.span[1]];
      const merged = text.slice(span[0], span[1]);
      const mergedNorm = shift(normalise(merged), span[0]);
      const classification = prev.inherited ? prev.classification : await classify(mergedNorm.text);
      if (UNCLEAR.has(classification.decision.status)) return single("single", true);
      tasks[tasks.length - 1] = { ...prev, text: merged, span, normalised: mergedNorm, classification };
      continue;
    }
    const classification = await classify(normalised.text);
    if (UNCLEAR.has(classification.decision.status)) return single("single", true);
    tasks.push({ order: tasks.length + 1, text: piece.text, span: piece.span, normalised, classification, inherited: false });
  }
  if (tasks.length === 1) return { sequencing: "single", tasks, splitUndone: false, tooManyTasks: false };
  return { sequencing: split.sequencing, tasks, splitUndone: false, tooManyTasks: false };
}
