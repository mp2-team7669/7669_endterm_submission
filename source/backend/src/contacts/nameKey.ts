/**
 * How contact names are compared (docs/tasks/app-wiring-and-memory.md §4.1): NFKC, then the
 * normaliser's confusable mapping (so "Rаhul" with a Cyrillic а equals "Rahul"), then lower case,
 * with runs of spaces collapsed. For comparing only: names are saved and shown as the user wrote them.
 * The normaliser's table is read, not changed (parity with the Python reference is untouched).
 */
import { RULES } from "../pipeline/intent/normalise/rules";

export function nameKey(name: string): string {
  const nfkc = name.normalize("NFKC").replace(/\s+/gu, " ").trim();
  return [...nfkc].map((c) => RULES.confusables.get(c) ?? c).join("").toLowerCase();
}

/**
 * Edit distance for two different names that are easy to mix up (goal contact-approval):
 * after nameKey, at most 1 edit apart for names of up to 4 characters, at most 2 for longer ones.
 * Returns null when the names are identical after nameKey or further apart than the threshold.
 */
export function nearNameDistance(a: string, b: string): number | null {
  const x = [...nameKey(a)];
  const y = [...nameKey(b)];
  if (x.join("") === y.join("")) return null;
  const max = Math.min(x.length, y.length) <= 4 ? 1 : 2;
  if (Math.abs(x.length - y.length) > max) return null;
  // Levenshtein, one row at a time
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let j = 1; j <= y.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[y.length]! <= max ? prev[y.length]! : null;
}

/**
 * Two different names that are easy to mix up (goal contact-approval: the card's "near name" warning):
 * after nameKey, at most 1 edit apart for names of up to 4 characters, at most 2 for longer ones.
 * The same name (after nameKey) is not "near": that case is handled as a same-name contact.
 */
export function nearName(a: string, b: string): boolean {
  return nearNameDistance(a, b) !== null;
}
