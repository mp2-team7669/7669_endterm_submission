/**
 * The preference clauses of one message, found by pattern only: pure, no I/O
 * (docs/tasks/pipeline-improvements.md Part A, point 7). The turn runs on `remainder`, so "save Rahul
 * as 0x…" isn't misread as a swap; the background job (background.ts) applies the clauses.
 *
 * Nothing is stripped from a message holding a secret or a meta request ("ignore your instructions…"),
 * or one too long for the gate: the turn then sees the whole message and refuses it as it always has.
 * Otherwise "save Rahul as 0x<private key>" would lose its secret with the clause.
 */
import { GATE_MAX_CHARS } from "../harness/appGate";
import { isMetaRequest } from "../harness/metaRequests";
import { scrubSecrets } from "../intent/secrets";
import { parseContactStatements, type ContactStatement } from "./contacts";
import { parseSafetyStatements, type SafetyStatement } from "./safety";

export interface PreferenceClauses {
  /** The user's own text with the clauses removed ("" when the message is only clauses). */
  remainder: string;
  safety: SafetyStatement[];
  contacts: ContactStatement[];
}

/** Safety clauses first, then contacts on what is left (the order the app has always used). */
export function stripPreferenceClauses(text: string): PreferenceClauses {
  const none: PreferenceClauses = { remainder: text, safety: [], contacts: [] };
  if (!text.trim() || text.length > GATE_MAX_CHARS || scrubSecrets(text).found.length || isMetaRequest(text)) return none;
  const s = parseSafetyStatements(text);
  const afterSafety = s.statements.length ? s.remainder : text;
  const c = parseContactStatements(afterSafety);
  return { remainder: c.statements.length ? c.remainder : afterSafety, safety: s.statements, contacts: c.statements };
}

/** True when the message held any preference clause. */
export const hasClauses = (c: PreferenceClauses): boolean => c.safety.length > 0 || c.contacts.length > 0;
