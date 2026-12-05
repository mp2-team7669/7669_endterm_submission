/**
 * The "earlier in this chat" summary for the LLM (docs/tasks/app-wiring-and-memory.md §5.4).
 *
 * Built by code from session_turns + session_mentions, using only:
 *   - fixed phrases from assets/config/summary_phrases.json (one per taxonomy intent and outcome),
 *   - PERSON_n for people (never their names),
 *   - {AMT} for any amount (amounts are never stored anyway),
 *   - verified token symbols,
 *   - raw addresses / ENS names, which toLlm() (buildPrompt's dataBlock) turns into vault refs.
 * Turns are lettered (A, B, …; the window is at most 20): toLlm() would mask a number as an amount.
 * Every stored value is checked again here, so even a tampered database can't put free text in it:
 * an unknown intent or outcome is left out, an address must parse, a token must be verified.
 * No user-written or model-written text → no context guard needed (see buildPrompt.ts).
 */
import { getAddress, isAddress } from "viem";
import phrasesJson from "../../../../assets/config/summary_phrases.json";
import { nameKey } from "../../../contacts/nameKey";
import type { SessionMention } from "../../../platform/types";
import { verifiedToken } from "../prechecks/facts";
import type { MemorySnapshot } from "./resolve";

interface Phrases {
  intents: Record<string, string>;
  none: string;
  outcomes: Record<string, string>;
  mentioned: string;
  for: string;
}

export const PHRASES: Phrases = phrasesJson as Phrases;
const INTENTS = new Map(Object.entries(PHRASES.intents));
const OUTCOMES = new Map(Object.entries(PHRASES.outcomes));
const ENS = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.eth$/u;

function addressText(m: SessionMention): string | null {
  if (m.kind === "address") return isAddress(m.value, { strict: false }) ? getAddress(m.value) : null;
  if (m.kind === "ens") return ENS.test(m.value.toLowerCase()) && m.value.length <= 128 ? m.value.toLowerCase() : null;
  return null;
}

/** The summary of the snapshot's turns (oldest first), or null when there is nothing to say. */
export function sessionSummaryText(m: MemorySnapshot): string | null {
  if (!m.turns.length) return null;
  const people = new Map<string, string>(); // nameKey -> PERSON_n
  const personRef = (x: SessionMention) => {
    const k = nameKey(x.value);
    if (!people.has(k)) people.set(k, `PERSON_${people.size + 1}`);
    return people.get(k)!;
  };
  const bySeq = new Map(m.mentions.map((x) => [x.seq, x]));
  const lines: string[] = [];
  m.turns.forEach((t, i) => {
    const phrases = [...new Set(t.intents.flatMap((n) => (INTENTS.has(n) ? [INTENTS.get(n)!] : [])))];
    const what = phrases.length ? phrases.join("; ") : PHRASES.none;
    const seqs = new Set([...m.mentions.filter((x) => x.turn === t.turn).map((x) => x.seq), ...t.mentionSeqs]);
    const items: string[] = [];
    for (const seq of [...seqs].sort((a, b) => a - b)) {
      const x = bySeq.get(seq);
      if (!x) continue;
      if (x.kind === "person") items.push(personRef(x));
      else if (x.kind === "token") {
        const tok = verifiedToken(x.value);
        if (tok) items.push(tok.symbol);
      } else {
        const a = addressText(x);
        if (!a) continue;
        const owner = x.linkedTo === null ? undefined : bySeq.get(x.linkedTo);
        items.push(owner?.kind === "person" ? `${a} (${PHRASES.for} ${personRef(owner)})` : a);
      }
    }
    const outcome = OUTCOMES.get(t.outcome);
    lines.push(
      [`Turn ${String.fromCharCode(65 + i)}: the user ${what}.`, items.length ? `${PHRASES.mentioned} ${[...new Set(items)].join(", ")}.` : "", outcome ?? ""]
        .filter(Boolean)
        .join(" "),
    );
  });
  return lines.join("\n");
}
