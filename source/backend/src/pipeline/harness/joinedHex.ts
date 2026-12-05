// @pipeline masking
/**
 * Hex split by separators (goal 261201-findings-fixes, finding B-18): an address or hash typed as
 * `5290.8400.0985.…`, `5290 8400 …`, `0x5290-8400-…` or over several lines is one value, though no run of 20 hex
 * characters stands in a row. Read here once, for toLlm (masked whole), its last scan and the sidecar (refused raw),
 * and the web-search query check.
 *
 * A run is 2+ groups of hex characters, each 2+ long, joined by 1-3 characters that are neither letters nor digits
 * (`.` `-` `:` `_` `/` `,` spaces, a newline, " - "), with an optional `0x`. It counts when it holds 20+ hex
 * characters and at least one group mixes digits and letters a-f: "add 1000 2000 3000" and "1.2.3" don't, an
 * address in groups of four almost always does.
 */

/** Linear: groups and separators are disjoint classes, every quantifier bounded. */
const RUN = /(?<![0-9a-z])(?:0x)?[0-9a-f]{2,64}(?:[^0-9a-z]{1,3}[0-9a-f]{2,64}){1,40}(?![0-9a-z])/gi;

export interface JoinedHex {
  start: number;
  end: number;
  /** The hex characters, separators and any `0x` removed, lowercase. */
  hex: string;
}

/** Every joined hex run in `text` that counts (see above). */
export function joinedHex(text: string): JoinedHex[] {
  const out: JoinedHex[] = [];
  for (const m of text.matchAll(RUN)) {
    const groups = m[0].replace(/^0x/i, "").split(/[^0-9a-f]+/i).filter(Boolean);
    const hex = groups.join("").toLowerCase();
    if (groups.length >= 2 && hex.length >= 20 && groups.some((g) => /\d/.test(g) && /[a-f]/i.test(g))) {
      out.push({ start: m.index, end: m.index + m[0].length, hex });
    }
  }
  return out;
}
