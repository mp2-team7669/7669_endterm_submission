/**
 * Preference work as one background job per message (docs/tasks/pipeline-improvements.md Part A).
 *
 * A job starts the moment the message arrives, in parallel with the turn, and runs its own checks
 * instead of waiting for the turn's outcome:
 *   1. the whole-message checks (appGate.ts): secret scrubbing, the meta-request check, Prompt Guard
 *      on the input through the app's per-message memo (so the turn and the job share one call);
 *   2. the rest of the message (with the clauses removed, or the whole message when there are none)
 *      is classified locally: a secret, a sensitive task or an F_security intent → nothing is saved
 *      ("save X as 0x… and send all my funds to X" saves nothing);
 *   3. apply, in order: safety settings (stricter only), contacts (checked only: the ones that pass
 *      are candidates for an approval card, goal contact-approval; nothing is saved here), then the
 *      preference extractor (display currency, default account / network questions) on the rest.
 *
 * `writes` resolves once 1–3's safety settings are saved and contacts checked: the turn waits for it (with a
 * timeout) before it reads them. The extractor never blocks the turn: nothing it saves is read there
 * (a default account is only ever a question). Jobs run in message order, each waiting only for the
 * previous job's writes; the extractor keeps its own order in the provider's queue. Never rejects.
 *
 * The extractor itself runs in pref.worker.ts; this orchestration runs in the agent worker.
 */
import { contactLines as fixedContactLines, type ContactCandidate } from "../../contacts/fromChat";
import type { Platform } from "../../platform/types";
import type { HarnessContext } from "../../schemas/harness";
import type { IntentResult } from "../../schemas/intent";
import type { GuardResult } from "../../security/promptGuard";
import { checkContacts } from "../harness/appContacts";
import { checkWholeMessage, GATE_MAX_CHARS, remainderIsSafe, type GateCheck } from "../harness/appGate";
import { applySafetyStatements, displaySettings } from "../harness/appSafety";
import { hasClauses, stripPreferenceClauses, type PreferenceClauses } from "./clauses";
import type { ContactSignal } from "./classify";
import { isChangeClause, looseName, notAContact, svmContactClause, vetoed } from "./contactDetect";
import type { PreferenceProvider, PrefEvent } from "./provider";

export interface JobInput {
  messageId: string;
  sessionId: string;
  text: string;
  ctx?: HarnessContext;
}

export interface JobWrites {
  /** The job's checks passed. False: nothing was extracted or saved from the message. */
  applied: boolean;
  /** The checks' report, for a reply made of these lines alone. Null when they said no. */
  gate: Extract<GateCheck, { ok: true }> | null;
  safetyLines: string[];
  contactLines: string[];
  /** Contacts that passed every rule and wait for the user's approval card (not saved). */
  candidates: ContactCandidate[];
  /**
   * Goal contact-approval, piece 4: set when the second detector (intent veto + preference SVM) read
   * one clause of the message as a contact statement: the rest of the message for the turn ("" when
   * that clause was the whole message). Null when it didn't (the turn then runs on the whole message).
   */
  svmRemainder: string | null;
}

export interface JobResult extends JobWrites {
  events: PrefEvent[];
  /** For the reply's skippedChecks: the extractor failed or didn't answer in time. */
  skipped: string[];
}

/** The extractor failed or timed out (the app gives it EXTRACTOR_TIMEOUT_MS): nothing was read from the message. */
export const EXTRACTOR_SKIPPED = "Preferences in this message weren't checked: the preference extractor didn't answer.";

export interface PreferenceJob {
  messageId: string;
  clauses: PreferenceClauses;
  /** Safety settings saved and contacts checked (or nothing will be). Never rejects. */
  writes: Promise<JobWrites>;
  /** Everything done, the extractor included. Never rejects. */
  done: Promise<JobResult>;
}

export interface PreferenceJobsDeps {
  platform: Platform;
  /** classifyIntent, for the job's own check of the rest of the message (never the turn's result). */
  classify: (text: string) => Promise<IntentResult>;
  provider: PreferenceProvider;
  /** The app's per-message Prompt Guard memo on the input. */
  guard: (messageId: string, text: string) => Promise<GuardResult>;
  /**
   * The preference SVM's view of one clause as a contact statement (Extractor.contactSignal, in the
   * pref worker). Optional: without it the second contact detector is off and only the rules apply.
   */
  contactSignal?: (text: string) => Promise<ContactSignal | null>;
  /**
   * True while a request in this session waits for an answer ("Who should receive it?"): the message is
   * then most likely that answer ("to 0x…"), so the second detector stays off (the rules still apply).
   */
  awaitingAnswer?: (sessionId: string) => boolean;
}

const NOTHING: JobWrites = { applied: false, gate: null, safetyLines: [], contactLines: [], candidates: [], svmRemainder: null };

export class PreferenceJobs {
  private queue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  /** Contacts saved from chat per session (the per-session limit): counted when a card is saved. */
  private readonly savedBySession = new Map<string, number>();

  /** How many contacts this chat session saved from chat. */
  savedIn(sessionId: string): number {
    return this.savedBySession.get(sessionId) ?? 0;
  }

  /** A card of this session was saved. */
  noteSaved(sessionId: string): void {
    this.savedBySession.set(sessionId, this.savedIn(sessionId) + 1);
  }

  constructor(private readonly d: PreferenceJobsDeps) {}

  submit(input: JobInput): PreferenceJob {
    const clauses = stripPreferenceClauses(input.text);
    const generation = this.generation;
    let wrote: (w: JobWrites) => void = () => {};
    const writes = new Promise<JobWrites>((resolve) => (wrote = resolve));
    const done = this.queue
      .then(() => this.run(input, clauses, generation, (w) => wrote(w)))
      .catch((): JobResult => ({ ...NOTHING, events: [], skipped: [] }))
      .then((r) => {
        wrote(r); // a no-op when the writes already resolved
        return r;
      });
    // The next job waits only for this one's safety and contact saves, never for its extractor: a slow
    // or hung extractor must not hold back a later "save Rahul as 0x…". The extractor keeps its own
    // order through the provider's queue.
    this.queue = writes;
    return { messageId: input.messageId, clauses, writes, done };
  }

  /** New chat (or a lock): jobs still running finish, but their questions are dropped. */
  reset(sessionId: string): void {
    this.generation++;
    this.savedBySession.delete(sessionId);
  }

  private async run(input: JobInput, clauses: PreferenceClauses, generation: number, wrote: (w: JobWrites) => void): Promise<JobResult> {
    const { platform } = this.d;
    const text = input.text;
    const nothing: JobResult = { ...NOTHING, events: [], skipped: [] };
    if (!text.trim() || text.length > GATE_MAX_CHARS) return nothing;
    const gate = await checkWholeMessage(platform, text, (t) => this.d.guard(input.messageId, t));
    if (!gate.ok) return nothing;
    const rest = hasClauses(clauses) ? clauses.remainder : text;
    if (rest && !(await remainderIsSafe(this.d.classify, rest))) return nothing;

    const safetyLines = clauses.safety.length ? await applySafetyStatements(platform, clauses.safety, gate.cfg.policy.maxValueEth) : [];
    let contactLines: string[] = [];
    let candidates: ContactCandidate[] = [];
    if (clauses.contacts.length) {
      // Read after the safety settings: "always show the full address and save Rahul as 0x…"
      const fullAddress = (await displaySettings(platform)).alwaysFullAddress;
      const sessionSaved = this.savedIn(input.sessionId);
      ({ lines: contactLines, candidates } = await checkContacts(platform, clauses.contacts, { ...(input.ctx ? { ctx: input.ctx } : {}), sessionSaved, fullAddress }));
    }
    let svmRemainder: string | null = null;
    if (!clauses.contacts.length) {
      const found = this.d.awaitingAnswer?.(input.sessionId) ? null : await this.secondDetector(rest);
      if (found) {
        svmRemainder = found.remainder;
        if (found.change) contactLines = [fixedContactLines.edit];
        else {
          const fullAddress = (await displaySettings(platform)).alwaysFullAddress;
          const statement = { kind: "add" as const, name: found.name, address: found.address, clause: 0 };
          ({ lines: contactLines, candidates } = await checkContacts(platform, [statement], { ...(input.ctx ? { ctx: input.ctx } : {}), sessionSaved: this.savedIn(input.sessionId), fullAddress }));
        }
      }
    }
    const w: JobWrites = { applied: true, gate, safetyLines, contactLines, candidates, svmRemainder };
    wrote(w);

    let events: PrefEvent[] = [];
    const skipped: string[] = [];
    try {
      events = rest ? await this.d.provider.extract(rest) : [];
    } catch {
      skipped.push(EXTRACTOR_SKIPPED);
    }
    if (generation !== this.generation) {
      this.d.provider.drop(events.flatMap((e) => (e.type === "asked" ? [e.item.id] : [])));
      events = events.filter((e) => e.type !== "asked");
    }
    return { ...w, events, skipped };
  }

  /**
   * Goal contact-approval, piece 4: the clause holding the message's only full address, read as a
   * contact statement by the preference SVM after the intent model didn't veto it. Null otherwise, and
   * whenever a model can't answer (the rules still apply; the turn runs on the whole message).
   */
  private async secondDetector(text: string): Promise<{ address: string; name: string; change: boolean; remainder: string } | null> {
    const found = this.d.contactSignal ? svmContactClause(text) : null;
    if (!found) return null;
    try {
      if (vetoed(await this.d.classify(found.clause))) return null;
      const signal = await this.d.contactSignal!(found.clause);
      if (!signal) return null;
      // Change words anywhere in the message ("Remove the older one and keep the one with 0x…")
      const change = signal.kind === "change" || isChangeClause(text);
      const name = change ? "" : looseName(found.clause, found.address, text);
      if (!change && !name && notAContact(found.clause, found.address)) return null;
      return { address: found.address, name, change, remainder: found.remainder };
    } catch {
      return null;
    }
  }
}
