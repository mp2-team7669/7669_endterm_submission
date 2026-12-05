/**
 * Reference words (docs/tasks/app-wiring-and-memory.md §5.3), found in the user's raw message with
 * their spans. him / her / them / usko … are treated the same: no gender is ever inferred from a name.
 */
export type RefKind = "person" | "address" | "token";

export interface RefHit {
  kind: RefKind;
  start: number;
  end: number;
  /** "them" / "unko": may mean several people (rule A 7). */
  plural: boolean;
}

const PERSON = /(?<![\p{L}\p{N}_])(same person|him|her|them|she|he|usko|use|unko|unhe|unhein|isko|uske|unke|inko)(?![\p{L}\p{N}_])/giu;
const PLURAL = new Set(["them", "unko", "unhe", "unhein", "unke"]);
const ADDRESS = /(?<![\p{L}\p{N}_])(?:that|same|this|wahi|wohi|usi)\s+(?:wallet\s+)?(?:address|addr|wallet)(?![\p{L}\p{N}_])/giu;
const SAME_TOKEN = /(?<![\p{L}\p{N}_])(?:same|wahi)\s+(?:token|coin)(?![\p{L}\p{N}_])/giu;
const IT = /(?<![\p{L}\p{N}_])it(?![\p{L}\p{N}_])/giu;

/** Words the slot filler may take as a recipient name that are really references. */
export const REFERENCE_NAMES: ReadonlySet<string> = new Set([
  "him", "her", "them", "she", "he", "usko", "use", "unko", "unhe", "unhein", "isko", "uske", "unke", "inko",
  "address", "addr", "wallet", "same person", "person", "that address", "same address", "this address", "it",
]);

function hits(re: RegExp, raw: string, kind: RefKind, plural = (_: string) => false): RefHit[] {
  return [...raw.matchAll(re)].map((m) => ({ kind, start: m.index, end: m.index + m[0].length, plural: plural(m[0].toLowerCase()) }));
}

/** Person and address references, and "same token". "it" (a token) is found by tokenIt(). */
export function findReferences(raw: string): RefHit[] {
  return [
    ...hits(PERSON, raw, "person", (w) => PLURAL.has(w)),
    ...hits(ADDRESS, raw, "address"),
    ...hits(SAME_TOKEN, raw, "token"),
  ].sort((a, b) => a.start - b.start);
}

/** "it" as a token reference: only used where a token is expected and missing. */
export function tokenIt(raw: string): RefHit[] {
  return hits(IT, raw, "token");
}

/** True when a recipient_name the slot filler found is a reference word, not a name. */
export function isReferenceName(value: string): boolean {
  return REFERENCE_NAMES.has(value.trim().toLowerCase().replace(/\s+/gu, " "));
}
