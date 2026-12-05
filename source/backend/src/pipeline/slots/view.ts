/**
 * One task's text as a sequence of words and normaliser entities, in order, with spans into the
 * whole prompt. Slot rules read this ("the TOKEN after 'to'", "the word before 'ko'") so every
 * value they take is a span of what the user typed.
 */
import type { Entity } from "../intent/normalise";

export type Span = [start: number, end: number];

export type Item =
  | { kind: "word"; text: string; lower: string; start: number; end: number }
  | { kind: "entity"; entity: Entity; start: number; end: number };

const WORD_G = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;

export class PieceView {
  readonly items: Item[];

  /** `text` is the whole prompt; `span` is this task's piece of it; entity offsets are into `text`. */
  constructor(
    readonly text: string,
    readonly span: Span,
    entities: readonly Entity[],
  ) {
    const inEntity = (s: number, e: number) => entities.some((x) => s < x.end && e > x.start);
    const words: Item[] = [];
    const piece = text.slice(span[0], span[1]);
    for (const m of piece.matchAll(WORD_G)) {
      const start = span[0] + m.index;
      const end = start + m[0].length;
      if (!inEntity(start, end)) words.push({ kind: "word", text: m[0], lower: m[0].toLowerCase().replace(/’/g, "'"), start, end });
    }
    const ents: Item[] = entities
      .filter((e) => e.start >= span[0] && e.end <= span[1])
      .map((e) => ({ kind: "entity", entity: e, start: e.start, end: e.end }));
    this.items = [...words, ...ents].sort((a, b) => a.start - b.start);
  }

  /** Index of every entity item of these types. */
  entities(...types: Entity["type"][]): number[] {
    return this.items.flatMap((it, i) => (it.kind === "entity" && types.includes(it.entity.type) ? [i] : []));
  }

  /** Index of every word item that is one of `words`. */
  words(words: ReadonlySet<string> | readonly string[]): number[] {
    const set = words instanceof Set ? words : new Set(words);
    return this.items.flatMap((it, i) => (it.kind === "word" && set.has(it.lower) ? [i] : []));
  }

  /** The lowercased word right before item i, or null if that is an entity or the start. */
  wordBefore(i: number): string | null {
    const it = this.items[i - 1];
    return it?.kind === "word" ? it.lower : null;
  }

  wordAfter(i: number): string | null {
    const it = this.items[i + 1];
    return it?.kind === "word" ? it.lower : null;
  }

  entityAt(i: number): Entity | null {
    const it = this.items[i];
    return it?.kind === "entity" ? it.entity : null;
  }

  raw(start: number, end: number): string {
    return this.text.slice(start, end);
  }
}
