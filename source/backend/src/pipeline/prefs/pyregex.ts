/**
 * Python `re` patterns, run in JavaScript with Python's results. The preference code is a port of a
 * Python notebook; its patterns stay written as Python so they can be compared with it line by line.
 *
 *   \b \d \s \w   Unicode-aware, as in Python (pyre.ts pieces; JavaScript's are ASCII-only)
 *   $             Python's end: the end of the text, or just before a final "\n"
 *   (?P<name>     JavaScript's (?<name>
 *   re.I          "i" + "u" folds case like Python (Kelvin sign, long s); İ and ı are matched through
 *                 a same-length shadow where both are "i", and every value is read from the real text
 *
 * Indices are UTF-16, as everywhere in JavaScript. Python counts code points: cpBefore, cpAfter and
 * cpLen convert where a pattern's window is a number of characters.
 */
import { B, D, ignoreCaseShadow, S, W_CLASS } from "../intent/normalise/pyre";

const SPACE_IN_CLASS = S.slice(1, -1);

/** The JavaScript source of a Python pattern. Throws on syntax this port does not translate. */
export function pySource(py: string): string {
  let out = "";
  let inClass = false;
  for (let i = 0; i < py.length; i++) {
    const c = py[i]!;
    if (c === "\\") {
      const n = py[++i];
      if (n === undefined) throw new Error("pySource: trailing backslash");
      if (n === "d") out += D;
      else if (n === "w") out += inClass ? W_CLASS : `[${W_CLASS}]`;
      else if (n === "s") out += inClass ? SPACE_IN_CLASS : S;
      else if (n === "b" && !inClass) out += B;
      else if ("bBDSWAZ".includes(n)) throw new Error(`pySource: \\${n} is not translated`);
      else out += `\\${n}`;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      out += c;
    } else if (c === "[") {
      inClass = true;
      out += c;
      if (py[i + 1] === "^") out += py[++i];
      if (py[i + 1] === "]") throw new Error("pySource: a class starting with ] is not translated");
    } else if (c === "$") {
      out += "(?=\\n?$)";
    } else if (c === "(" && py.startsWith("?P<", i + 1)) {
      out += "(?<";
      i += 3;
    } else {
      out += c;
    }
  }
  return out;
}

export interface PyRe {
  /** re.I */
  readonly ignoreCase: boolean;
  readonly any: RegExp;
  readonly start: RegExp;
  readonly whole: RegExp;
}

/** Compiles a Python pattern once, for search, match (at the start) and fullmatch. */
export function pyRe(py: string, ignoreCase = false): PyRe {
  const src = pySource(py);
  const f = `dgu${ignoreCase ? "i" : ""}`;
  return { ignoreCase, any: new RegExp(src, f), start: new RegExp(`^(?:${src})`, f), whole: new RegExp(`^(?:${src})$`, f) };
}

/** A match with Python's accessors; every value comes from the real text, not the shadow. */
export interface PyMatch {
  start: number;
  end: number;
  /** m.group(0) */
  text: string;
  /** m.group(name); undefined when the group did not take part. */
  group(name: string): string | undefined;
  /** m.span(name), or the whole match without a name. */
  span(name?: string): [number, number];
}

function target(p: PyRe, text: string): string {
  return p.ignoreCase ? ignoreCaseShadow(text) : text;
}

function wrap(m: RegExpExecArray, text: string): PyMatch {
  const start = m.index;
  const end = start + m[0].length;
  const span = (name?: string): [number, number] => {
    if (!name) return [start, end];
    const s = m.indices?.groups?.[name];
    if (!s) throw new Error(`no group ${name} in the match`);
    return [s[0], s[1]];
  };
  return {
    start,
    end,
    text: text.slice(start, end),
    group: (name) => {
      const s = m.indices?.groups?.[name];
      return s ? text.slice(s[0], s[1]) : undefined;
    },
    span,
  };
}

function first(rx: RegExp, p: PyRe, text: string): PyMatch | null {
  rx.lastIndex = 0;
  const m = rx.exec(target(p, text));
  return m ? wrap(m, text) : null;
}

/** re.search */
export const search = (p: PyRe, text: string): PyMatch | null => first(p.any, p, text);
/** re.match */
export const match = (p: PyRe, text: string): PyMatch | null => first(p.start, p, text);
/** re.fullmatch */
export const fullmatch = (p: PyRe, text: string): PyMatch | null => first(p.whole, p, text);

/** re.finditer */
export function finditer(p: PyRe, text: string): PyMatch[] {
  return [...target(p, text).matchAll(p.any)].map((m) => wrap(m, text));
}

/** re.sub with a fixed replacement. */
export function sub(p: PyRe, replace: string, text: string): string {
  let out = "";
  let last = 0;
  for (const m of finditer(p, text)) {
    out += text.slice(last, m.start) + replace;
    last = m.end;
  }
  return out + text.slice(last);
}

/** re.split (patterns without groups; empty matches do not split). */
export function split(p: PyRe, text: string): string[] {
  const out: string[] = [];
  let last = 0;
  for (const m of finditer(p, text)) {
    if (m.end === m.start) continue;
    out.push(text.slice(last, m.start));
    last = m.end;
  }
  out.push(text.slice(last));
  return out;
}

/** Python len(): code points. */
export const cpLen = (s: string): number => [...s].length;

/** text[max(0, i - n):i] with i a UTF-16 index and n code points. */
export function cpBefore(text: string, i: number, n: number): string {
  const cps = [...text.slice(0, i)];
  return cps.slice(Math.max(0, cps.length - n)).join("");
}

/** text[i:i + n] with i a UTF-16 index and n code points. */
export function cpAfter(text: string, i: number, n: number): string {
  return [...text.slice(i)].slice(0, n).join("");
}

/** int() of a run of Unicode decimal digits ("12", "५"): each Nd block is ten consecutive code points from 0. */
export function pyInt(digits: string): number {
  let n = 0;
  for (const ch of digits) {
    const cp = ch.codePointAt(0)!;
    let zero = cp;
    while (zero > 0 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
    n = n * 10 + ((cp - zero) % 10);
  }
  return n;
}
