/**
 * A working string that remembers, for every UTF-16 unit, which span of the raw input it came
 * from. This is how entity offsets point into the original prompt even after NFKC, zero-width
 * removal and masking have changed the text. Inserted characters (padding spaces, placeholders,
 * "usd" / "percent") have no source.
 */
import type { EntityType } from "./rules";

export type Span = [start: number, end: number];

export interface Tracked {
  s: string;
  /** Source span per UTF-16 unit of `s`; -1 for inserted characters. */
  start: number[];
  end: number[];
}

export function fromRaw(raw: string): Tracked {
  const start: number[] = [];
  const end: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    start.push(i);
    end.push(i + 1);
  }
  return { s: raw, start, end };
}

export class TrackedBuilder {
  private parts: string[] = [];
  private starts: number[] = [];
  private ends: number[] = [];

  /** Copy t.s[from, to) with its sources. */
  copy(t: Tracked, from: number, to: number): void {
    if (to <= from) return;
    this.parts.push(t.s.slice(from, to));
    for (let i = from; i < to; i++) {
      this.starts.push(t.start[i]!);
      this.ends.push(t.end[i]!);
    }
  }

  /** Text that has no source in the input. */
  insert(str: string): void {
    this.parts.push(str);
    for (let i = 0; i < str.length; i++) {
      this.starts.push(-1);
      this.ends.push(-1);
    }
  }

  /** Text that came from `span` as a whole (e.g. the NFKC form of one segment). */
  mapped(str: string, span: Span): void {
    this.parts.push(str);
    for (let i = 0; i < str.length; i++) {
      this.starts.push(span[0]);
      this.ends.push(span[1]);
    }
  }

  build(): Tracked {
    return { s: this.parts.join(""), start: this.starts, end: this.ends };
  }
}

/** The raw-input span covered by t.s[from, to), or null if every unit there was inserted. */
export function spanOf(t: Tracked, from: number, to: number): Span | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = from; i < to; i++) {
    const s = t.start[i]!;
    if (s < 0) continue;
    lo = Math.min(lo, s);
    hi = Math.max(hi, t.end[i]!);
  }
  return lo === Infinity ? null : [lo, hi];
}

export interface Match {
  start: number;
  end: number;
  /** The matched text, read from the real string (not from a case-folding shadow). */
  text: string;
  groups: RegExpExecArray;
  span: Span | null;
}

/**
 * Python re.sub(pattern, fn, t) on a tracked string. `fn` returns the replacement, or undefined
 * to keep the match. `haystack` lets case-insensitive patterns run on a same-length shadow.
 */
export function replaceTracked(t: Tracked, re: RegExp, fn: (m: Match) => string | undefined, haystack = t.s): Tracked {
  if (!re.global) throw new Error("replaceTracked needs a /g regex");
  re.lastIndex = 0;
  const b = new TrackedBuilder();
  let last = 0;
  let changed = false;
  for (let m = re.exec(haystack); m !== null; m = re.exec(haystack)) {
    const start = m.index;
    const end = start + m[0].length;
    if (end === start) {
      // None of the normaliser's patterns can match empty; step over it like re.sub would.
      re.lastIndex = start + (haystack.codePointAt(start)! > 0xffff ? 2 : 1);
      continue;
    }
    const out = fn({ start, end, text: t.s.slice(start, end), groups: m, span: spanOf(t, start, end) });
    if (out === undefined) continue;
    b.copy(t, last, start);
    b.insert(out);
    last = end;
    changed = true;
  }
  if (!changed) return t;
  b.copy(t, last, t.s.length);
  return b.build();
}

// ---------- placeholders ----------

/** Python uses private-use characters as one-character placeholders while it works. */
export const PUA_FIRST = 0xe000;
export const PUA_LAST = 0xf8ff;
export const PUA_CLASS = "\\ue000-\\uf8ff";
export const isPua = (c: string): boolean => c.length === 1 && c.charCodeAt(0) >= PUA_FIRST && c.charCodeAt(0) <= PUA_LAST;

export interface MaskedEntity {
  type: EntityType;
  value: string;
  span: Span;
}

/** Python _Masker: one private-use character per masked entity, remembering what it hid. */
export class Masker {
  private table = new Map<string, MaskedEntity>();

  /** A new placeholder character, or null once the private-use area is used up (> 6,400 entities). */
  new(type: EntityType, value: string, span: Span): string | null {
    const code = PUA_FIRST + this.table.size;
    if (code > PUA_LAST) return null;
    const ch = String.fromCharCode(code);
    this.table.set(ch, { type, value, span });
    return ch;
  }

  get(ch: string): MaskedEntity | undefined {
    return this.table.get(ch);
  }

  typ(ch: string): EntityType | undefined {
    return this.table.get(ch)?.type;
  }

  /** Placeholder characters of these types, in creation order (Python iterates M.table). */
  charsOfType(types: readonly EntityType[]): string[] {
    return [...this.table].filter(([, e]) => types.includes(e.type)).map(([ch]) => ch);
  }
}
