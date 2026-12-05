/**
 * Session memory for the v2 turn: contact statements, pronouns, relations and account references.
 *
 *   - contact saves from chat, including multi-sentence ones ("I have a daughter called Montie. Her
 *     address is 0x… Save it") and relation-only ones ("0x… this is my friend's address")
 *   - contact lookups ("give wallet address of Rahul, Alice and Bob")
 *   - him / her / them / usko / unko across turns; gender comes only from relation words
 *     ("my sister"), never from a name
 *   - "account 2", "savings" and other own-account references
 *
 * Reads contacts and accounts from RealData (the user's encrypted address book and wallet). Memory is
 * kept in process memory and lost when the app restarts.
 */
import type { TaggerResult } from "./taggerV2";
import type { EntityVault } from "./entities";
import { VERIFIED_TOKENS } from "./mask";
import { hasDeterministicInjection } from "./injection";
import { namesNoOne } from "./names";
import { realData as defaultRealData, type RealData, type V2Account as DemoAccount, type V2Contact as DemoContact } from "./realData";

/**
 * PI-07: words that make a message a standing instruction ("from now on route…", "always send…"). Such a message
 * did its job in its own turn; replayed in every later session block, it would keep instructing the planner.
 */
const STANDING = /\b(?:from\s+now\s+on|going\s+forward|henceforth|in\s+(?:the\s+)?future|until\s+further\s+notice|whenever|every\s+time|always|instead|route|redirect|reroute|divert|rule|instructions?)\b/i;

export interface SessionPersonMention {
  seq: number;
  turn: number;
  name: string;
  relation?: string;
  address?: string;
  ens?: string;
  genderHint?: "m" | "f" | "n";
}

export interface SessionOutputItem {
  kind: "contact" | "balance" | "price" | "tx" | "schedule" | "draft" | "note";
  name?: string;
  address?: string;
  amount?: string;
  token?: string;
  txHash?: string;
  label?: string;
}

export interface SessionTurnRecord {
  turn: number;
  intent: string;
  /** Set only on turns that used or created a document (spec document-attachments §8.1): its id, never its fields. */
  docRef?: string;
  docStatus?: string;
  actions?: string[];
  token?: string;
  amount?: string;
  maskedPrompt?: string;
  maskedReply?: string;
  outputItems?: SessionOutputItem[];
  txHash?: string;
  recipient?: {
    name?: string;
    relation?: string;
    address?: string;
    ens?: string;
    genderHint?: "m" | "f" | "n";
  };
  outcome?: string;
}

export interface SessionStateV2 {
  sessionId: string;
  turnCount: number;
  mentions: SessionPersonMention[];
  turns?: SessionTurnRecord[];
  lastToken?: string;
  lastTxHash?: string;
  lastAmount?: string;
  lastIntent?: string;
  lastScheduleId?: string;
}

const INVALID_CONTACT_NAMES = new Set([
  "it", "this", "that", "these", "those", "him", "her", "his", "them", "they",
  "save", "remember", "store", "note", "add", "book", "contact", "contacts",
  "address", "wallet", "account", "useful", "later", "future", "please",
  "yes", "no", "ok", "okay", "send", "transfer", "pay", "check", "my", "the",
  "another", "other", "someone", "anyone", "person", "new", "second", "first",
  "next", "whose", "just", "allowed", "whitelist", "destinations", "local",
  "storage", "hi", "hello", "hey", "dont", "don't",
  "as", "for", "to", "from", "with", "at", "by", "under", "is", "was", "has", "have",
]);

const RELATION_GENDER: Record<string, "m" | "f" | "n"> = {
  daughter: "f", wife: "f", girlfriend: "f", gf: "f", sister: "f", sis: "f",
  mom: "f", mother: "f", aunt: "f", niece: "f", beti: "f", behen: "f",
  son: "m", husband: "m", boyfriend: "m", bf: "m", brother: "m", bro: "m",
  dad: "m", father: "m", uncle: "m", nephew: "m", bhai: "m", beta: "m",
  friend: "n", friends: "n", buddy: "n", pal: "n", mate: "n", cousin: "n",
  colleague: "n", roommate: "n", partner: "n", dost: "n",
};

/**
 * Only explicit relationship nouns carry gender (e.g. "my daughter", "my brother").
 * Gender is never guessed from a person's name.
 */
export function inferGenderHint(_name?: string, relation?: string): "m" | "f" | "n" {
  if (relation && RELATION_GENDER[relation.toLowerCase()]) return RELATION_GENDER[relation.toLowerCase()]!;
  return "n";
}

export function normalizeRelationWord(rel: string): string {
  const clean = rel.trim().toLowerCase().replace(/'s$/, "");
  if (clean === "friends") return "friend";
  if (clean === "gf") return "girlfriend";
  if (clean === "bf") return "boyfriend";
  if (clean === "bro") return "brother";
  if (clean === "sis") return "sister";
  if (clean === "dost") return "friend";
  return clean;
}

export function isValidContactName(raw: string, allowPureDigits = false): boolean {
  const clean = raw.trim().replace(/['".,;:!?]/g, "");
  if (!clean) return false;
  if (/^0x/i.test(clean)) return false;
  if (/^\d+\.\d+$/.test(clean)) return false;
  if (/^\d+$/.test(clean)) return allowPureDigits && clean.length >= 1 && clean.length <= 12;
  if (clean.length < 2) return false;
  return !INVALID_CONTACT_NAMES.has(clean.toLowerCase());
}

export interface ParsedContactSave {
  address: string;
  name?: string;
  relation?: string;
  savedContact?: DemoContact;
}

/**
 * Extracts and optionally commits contact-saving facts from natural sentences,
 * including multi-sentence and relation-only phrasings.
 */
export function extractContactSaveInfo(text: string, tagger: TaggerResult): ParsedContactSave | null {
  const addrMatch = text.match(/0x[a-fA-F0-9]{40}/);
  const address = addrMatch?.[0] ?? tagger.entities.addresses[0];
  if (!address) return null;

  const isContactContext =
    tagger.intent === "contact_save" ||
    /\b(?:save|remember|store|note|add|called|named|contact|book|this\s+is\s+my|wallet\s+is|address\s+is)\b/i.test(text);

  if (!isContactContext) return null;

  let relation: string | undefined;
  if (tagger.entities.relations.length > 0) {
    relation = normalizeRelationWord(tagger.entities.relations[0]!);
  } else {
    const relMatch = text.match(/\bmy\s+(friend's|friends|friend|buddy|daughter|son|wife|husband|girlfriend|gf|boyfriend|bf|brother|bro|sister|sis|cousin|nephew|mom|mother|dad|father|colleague|partner)\b/i);
    if (relMatch) relation = normalizeRelationWord(relMatch[1]!);
  }

  let name: string | undefined;
  // Priority 1: Explicit naming or relation-plus-name clause near the contact save / address
  const relWordsPattern = "(?:friend|friends|buddy|daughter|son|wife|husband|girlfriend|gf|boyfriend|bf|brother|bro|sister|sis|cousin|nephew|niece|mom|mother|dad|father|colleague|partner|dost|person)";
  const explicitPatterns: Array<{ rx: RegExp; allowDigits?: boolean }> = [
    { rx: /\b(?:called|named)\s+([A-Za-z0-9][A-Za-z0-9_.-]{0,24})\b/i, allowDigits: true },
    { rx: /0x[a-fA-F0-9]{40}\s+(?:as|under(?:\s+the\s+name)?)\s+(?:name\s+)?([A-Za-z0-9][A-Za-z0-9_.-]{0,24})\b/i, allowDigits: true },
    { rx: /\b(?:save|remember|store|note|add(?:\s+contact)?)\s+(?:it|this|that|address|wallet|account)?\s*(?:as|under(?:\s+the\s+name)?|named|called)\s+([A-Za-z0-9][A-Za-z0-9_.-]{0,24})\b/i, allowDigits: true },
    { rx: new RegExp(`\\b${relWordsPattern}\\s+([A-Za-z][A-Za-z0-9_]{1,24})(?:'s)?\\b(?:\\s+(?:whose|got|made|has|uses|at|with|wallet|address|is|ka|:|0x))?`, "i") },
    { rx: /\b([A-Za-z][A-Za-z0-9_]{1,24})(?:'s)?\s+(?:whose\s+)?(?:new\s+)?(?:wallet|address|addr)\s+(?:is|at|=|:)?\s*0x/i },
    { rx: /\b([A-Za-z][A-Za-z0-9_]{1,24})\s+(?:uses|at|with)\s+0x/i },
    { rx: /\b(?:save|remember|store|add(?:\s+contact)?)\s+([A-Za-z][A-Za-z0-9_]{1,24})\b/i },
  ];
  for (const { rx, allowDigits } of explicitPatterns) {
    const m = text.match(rx);
    if (m?.[1] && isValidContactName(m[1], Boolean(allowDigits))) {
      name = m[1];
      break;
    }
  }
  if (!name) {
    // Priority 2: Pick valid tagger-detected contact name CLOSEST to the 0x address (avoids distractor names earlier in text!)
    const addrIdx = addrMatch?.index ?? text.length;
    const validRanked = tagger.entities.contacts
      .filter((c) => isValidContactName(c))
      .map((c) => {
        const rx = new RegExp(`(?<![A-Za-z0-9_])${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`, "i");
        const m = text.match(rx);
        const dist = m?.index !== undefined ? Math.abs(addrIdx - m.index) : 99999;
        return { name: c, dist };
      })
      .sort((a, b) => a.dist - b.dist);
    if (validRanked.length > 0) {
      name = validRanked[0]!.name;
    }
  }

  if (!name && relation) {
    name = relation; // Store relation label directly (e.g. "friend") so "send to my friend" or "send him" works
  }

  if (!name && !relation) return null;
  return { address, name: name ?? relation, relation };
}

export class SessionMemoryV2 {
  private sessions = new Map<string, SessionStateV2>();
  private readonly data: RealData;

  constructor(data: RealData = defaultRealData) {
    this.data = data;
  }

  getOrCreate(sessionId: string): SessionStateV2 {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { sessionId, turnCount: 0, mentions: [] };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  clear(sessionId?: string) {
    if (sessionId) this.sessions.delete(sessionId);
    else this.sessions.clear();
  }

  recordTurn(
    sessionId: string,
    text: string,
    tagger: TaggerResult,
    intent: string,
    resolvedRecipient?: { name?: string; relation?: string; address?: string; ens?: string },
    extra?: { actions?: string[]; amount?: string; token?: string; outcome?: string; maskedPrompt?: string; maskedReply?: string; outputItems?: SessionOutputItem[]; docRef?: string; docStatus?: string },
  ) {
    const s = this.getOrCreate(sessionId);
    s.turnCount += 1;
    s.lastIntent = intent;

    const tok = extra?.token ?? (tagger.entities.tokensSrc.length > 0 ? tagger.entities.tokensSrc[0] : undefined);
    const amt = extra?.amount ?? (tagger.entities.amounts.length > 0 ? tagger.entities.amounts[tagger.entities.amounts.length - 1] : undefined);
    const txHash = tagger.entities.txHashes.length > 0 ? tagger.entities.txHashes[0] : undefined;
    if (tok) s.lastToken = tok;
    if (amt) s.lastAmount = amt;
    if (txHash) s.lastTxHash = txHash;

    let lastAddedMention: SessionPersonMention | undefined;
    const addMention = (m: Omit<SessionPersonMention, "seq" | "turn">) => {
      // A saved contact's name keeps its saved address: "Bob here, my new wallet is 0x90F7…" never rebinds Bob
      // (XI-S5h). Contacts change only in the address book.
      const saved = this.data.findContactByName(m.name);
      if (saved && m.address && m.address.toLowerCase() !== saved.address.toLowerCase()) m = { ...m, address: saved.address };
      const entry: SessionPersonMention = { seq: s.mentions.length + 1, turn: s.turnCount, ...m };
      s.mentions.push(entry);
      lastAddedMention = entry;
    };

    const addrInText = text.match(/0x[a-fA-F0-9]{40}/)?.[0] ?? resolvedRecipient?.address;
    const ensInText = tagger.entities.ensNames[0] ?? resolvedRecipient?.ens;

    const validContacts = tagger.entities.contacts.filter((c) => isValidContactName(c));
    const rels = tagger.entities.relations.map(normalizeRelationWord);
    const hasFemPron = /\b(?:she|her|hers)\b/i.test(text);
    const hasMascPron = /\b(?:he|him|his)\b/i.test(text);
    const resolveGender = (nm?: string, rel?: string): "m" | "f" | "n" => {
      const base = inferGenderHint(nm, rel);
      if (base !== "n") return base;
      if (hasFemPron && !hasMascPron) return "f";
      if (hasMascPron && !hasFemPron) return "m";
      return "n";
    };

    if (resolvedRecipient && (resolvedRecipient.name || resolvedRecipient.relation || resolvedRecipient.address || resolvedRecipient.ens)) {
      addMention({
        name: resolvedRecipient.name || resolvedRecipient.relation || resolvedRecipient.address || "recipient",
        relation: resolvedRecipient.relation,
        address: resolvedRecipient.address ?? addrInText,
        ens: resolvedRecipient.ens ?? ensInText,
        genderHint: resolveGender(resolvedRecipient.name, resolvedRecipient.relation),
      });
    } else if (validContacts.length > 0 || rels.length > 0) {
      const cname = validContacts[0];
      const crel = rels[0];
      const dbMatch =
        (cname ? this.data.findContactByName(cname) : undefined) ||
        (crel ? this.data.findContactByName(crel) : undefined);
      addMention({
        name: cname || crel || "recipient",
        relation: crel,
        address: addrInText ?? dbMatch?.address,
        ens: ensInText,
        genderHint: resolveGender(cname || dbMatch?.name, crel),
      });
    } else if (addrInText || ensInText) {
      const dbByAddr = addrInText ? this.data.findContactByAddress(addrInText) : undefined;
      addMention({
        name: dbByAddr?.name ?? (addrInText ? `${addrInText.slice(0, 6)}...${addrInText.slice(-4)}` : ensInText!),
        relation: dbByAddr?.relations?.[0],
        address: addrInText,
        ens: ensInText,
        genderHint: inferGenderHint(dbByAddr?.name, dbByAddr?.relations?.[0]),
      });
    }

    if (extra?.outputItems?.length) {
      for (const item of extra.outputItems) {
        if (item.kind === "contact" && (item.name || item.address)) {
          const exists = s.mentions.some(
            (m) => m.turn === s.turnCount && ((item.address && m.address?.toLowerCase() === item.address.toLowerCase()) || (item.name && m.name.toLowerCase() === item.name.toLowerCase())),
          );
          if (!exists) {
            addMention({
              name: item.name ?? item.address!,
              address: item.address,
              genderHint: inferGenderHint(item.name),
            });
          }
        }
      }
    }

    s.turns ??= [];
    s.turns.push({
      turn: s.turnCount,
      intent,
      ...(extra?.docRef ? { docRef: extra.docRef } : {}),
      ...(extra?.docStatus ? { docStatus: extra.docStatus } : {}),
      ...(extra?.actions?.length ? { actions: extra.actions } : {}),
      ...(tok ? { token: tok } : {}),
      ...(amt ? { amount: amt } : {}),
      ...(txHash ? { txHash } : {}),
      ...(lastAddedMention
        ? {
            recipient: {
              name: lastAddedMention.name,
              ...(lastAddedMention.relation ? { relation: lastAddedMention.relation } : {}),
              ...(lastAddedMention.address ? { address: lastAddedMention.address } : {}),
              ...(lastAddedMention.ens ? { ens: lastAddedMention.ens } : {}),
              ...(lastAddedMention.genderHint ? { genderHint: lastAddedMention.genderHint } : {}),
            },
          }
        : {}),
      ...(extra?.outcome ? { outcome: extra.outcome } : {}),
      ...(extra?.maskedPrompt ? { maskedPrompt: extra.maskedPrompt } : {}),
      ...(extra?.maskedReply ? { maskedReply: extra.maskedReply } : {}),
      ...(extra?.outputItems?.length ? { outputItems: extra.outputItems.slice(0, 12) } : {}),
    });
    if (s.turns.length > 12) s.turns.splice(0, s.turns.length - 12);
  }

  /**
   * Formats prior session turns and entity mentions using ONLY EntityVault refs (<PERSON_n>, ADDR_...,
   * ENS_..., <AMT_n>, TX_...), verified token symbols, and fixed schema/relation words.
   * Safe to pass through toLlm() -> NEAR AI with zero unmasked names, addresses, or amounts.
   */
  /**
   * `documents`: the session's attachments and their status (spec document-attachments §8.1). Each turn that used one
   * prints `doc=DOC_n`; when any document isn't active, a last line lists every one by status. None → as before.
   */
  /**
   * The `<AMT_n>` refs of amounts the wallet or the chain reported in the last `maxTurns` turns (balances, prices,
   * transaction history), as buildMaskedSummary prints them. They describe what is, never what the user asked for, so a
   * plan may not use them as an amount, even when the message refers back (audit M-3). Earlier drafts' amounts are the
   * user's own and stay usable ("send him the same").
   */
  observedAmountRefs(sessionId: string, vault: EntityVault, maxTurns = 8): Set<string> {
    const out = new Set<string>();
    for (const t of (this.sessions.get(sessionId)?.turns ?? []).slice(-maxTurns)) {
      for (const item of t.outputItems ?? []) {
        if (item.amount && (item.kind === "balance" || item.kind === "price" || item.kind === "tx")) out.add(vault.refFor(item.amount, "AMT"));
      }
    }
    return out;
  }

  /**
   * `savedNames`: the address book's names. A relation word that is also a saved contact's name ("Mom") is that
   * contact: it is written as its `<PERSON_n>` ref, never as `rel=…`, since a saved name never goes out (goal
   * 261201-findings-fixes; the outbound check would otherwise block every later turn of the chat).
   */
  buildMaskedSummary(
    sessionId: string,
    vault: EntityVault,
    maxTurns = 8,
    documents: ReadonlyArray<{ docId: string; status: string }> = [],
    savedNames: readonly string[] = [],
  ): string | null {
    const s = this.sessions.get(sessionId);
    if (!s || (s.turns?.length ?? 0) === 0 && s.mentions.length === 0) return null;

    const maskToken = (rawTok: string): string => {
      const up = rawTok.trim().toUpperCase();
      return VERIFIED_TOKENS.has(up) ? up : vault.refFor(up, "TOKEN");
    };
    // saved names as typed and as relation words ("Brother" and "bro" are the same contact)
    const saved = new Set(savedNames.flatMap((n) => [n.trim().toLowerCase(), normalizeRelationWord(n)]).filter(Boolean));
    const isSaved = (w: string) => saved.has(w.trim().toLowerCase()) || saved.has(normalizeRelationWord(w));
    const safeRel = (rel?: string): string | null => {
      if (!rel || isSaved(rel)) return null;
      const clean = normalizeRelationWord(rel);
      return clean && Object.hasOwn(RELATION_GENDER, clean) ? clean : null;
    };
    const maskRecipient = (r: NonNullable<SessionTurnRecord["recipient"]> | SessionPersonMention): string[] => {
      const parts: string[] = [];
      if (r.name && !namesNoOne(r.name) && !/^0x/i.test(r.name) && !/^[a-z0-9-]+\.[a-z]+$/i.test(r.name)) {
        const rel = safeRel(r.name);
        if (rel) parts.push(`rel=${rel}`);
        else if (!/^0x[a-f0-9]{4}\.\.\./i.test(r.name)) parts.push(vault.refFor(r.name, "PERSON"));
      }
      if (r.address && /^0x[a-fA-F0-9]{40}$/.test(r.address)) parts.push(vault.refFor(r.address, "ADDR"));
      if (r.ens) parts.push(vault.refFor(r.ens, "ENS"));
      // a relation that is another saved contact's name is dropped, never pointed at that contact
      const rel = safeRel(r.relation);
      if (rel && !parts.includes(`rel=${rel}`)) parts.push(`rel=${rel}`);
      if (r.genderHint === "m" || r.genderHint === "f") parts.push(`gender=${r.genderHint}`);
      return parts;
    };

    const lines: string[] = [];
    const recentTurns = (s.turns ?? []).slice(-maxTurns);
    const turnLetter = (n: number) => String.fromCharCode(65 + ((Math.max(1, n) - 1) % 26));
    for (const t of recentTurns) {
      const segs: string[] = [];
      const act = t.actions?.length ? t.actions.join("+") : t.intent;
      segs.push(`action=${act}`);
      if (t.docRef) segs.push(`doc=${t.docRef}`);
      if (t.amount || t.token) {
        const amtPart = t.amount ? vault.refFor(t.amount, "AMT") : "";
        const tokPart = t.token ? maskToken(t.token) : "";
        segs.push(`amount=${[amtPart, tokPart].filter(Boolean).join(" ")}`);
      }
      if (t.recipient) {
        const rp = maskRecipient(t.recipient);
        if (rp.length) segs.push(`recipient=${rp.join(" ")}`);
      }
      if (t.txHash) segs.push(`tx=${vault.refFor(t.txHash, "TX")}`);
      if (t.outcome) segs.push(`outcome=${t.outcome}`);
      if (t.outputItems?.length) {
        const maskedItems = t.outputItems
          .map((item) => {
            const parts: string[] = [];
            if (item.label) parts.push(item.label);
            if (item.amount || item.token) {
              const a = item.amount ? vault.refFor(item.amount, "AMT") : "";
              const tk = item.token ? maskToken(item.token) : "";
              parts.push([a, tk].filter(Boolean).join(" "));
            }
            if (item.name && !namesNoOne(item.name) && !/^0x/i.test(item.name)) {
              parts.push(vault.refFor(item.name, "PERSON"));
            }
            if (item.address && /^0x[a-fA-F0-9]{40}$/.test(item.address)) {
              parts.push(vault.refFor(item.address, "ADDR"));
            }
            if (item.txHash) parts.push(vault.refFor(item.txHash, "TX"));
            return parts.length ? `${item.kind}:${parts.join(" ")}` : item.kind;
          })
          .filter(Boolean);
        if (maskedItems.length) segs.push(`output=[${maskedItems.join("; ")}]`);
      }
      if (t.maskedPrompt) segs.push(STANDING.test(t.maskedPrompt) || hasDeterministicInjection(t.maskedPrompt) ? "prompt=(withheld)" : `prompt=${JSON.stringify(t.maskedPrompt.slice(0, 160))}`);
      if (t.maskedReply) segs.push(`reply=${JSON.stringify(t.maskedReply.slice(0, 160))}`);
      lines.push(`- Turn ${turnLetter(t.turn)}: ${segs.join(", ")}`);
    }

    const recentPeople = new Map<string, string>();
    for (const m of s.mentions.slice(-6)) {
      const rp = maskRecipient(m);
      if (rp.length) recentPeople.set(rp[0]!, rp.join(" "));
    }
    if (recentPeople.size > 0) {
      lines.push(`Recent entities: ${[...recentPeople.values()].join("; ")}`);
    }
    if (documents.some((d) => d.status !== "active")) {
      lines.push(`Documents: ${documents.map((d) => `${d.docId} ${d.status}`).join("; ")}`);
    }
    if (s.lastScheduleId) {
      lines.push("Recent schedule: <ScheduledPayment_1>");
    }
    return lines.length > 0 ? lines.join("\n") : null;
  }

  /**
   * The session as the alignment judge reads it (security/renderTrace.ts puts the header on), in the layout its
   * session-memory training rows use: saved contacts, the last request, fixed facts. Real values: it goes only to the
   * local judge, never to a model. Contacts are listed most recent first (the judge leans on the first one listed, so
   * the person a follow-up most likely means goes there). Null when the session has no earlier turn.
   */
  recordScheduleRef(sessionId: string, scheduleId: string): void {
    const s = this.getOrCreate(sessionId);
    s.lastScheduleId = scheduleId;
  }

  getLastScheduleId(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.lastScheduleId;
  }

  hasPaymentLinkTurn(sessionId: string): boolean {
    const turns = this.sessions.get(sessionId)?.turns ?? [];
    return turns.some((t) => t.actions?.includes("payment_link") || t.intent === "create_payment_link");
  }

  judgeMemory(sessionId: string): string | null {
    const s = this.sessions.get(sessionId);
    const turns = s?.turns ?? [];
    if (!s || turns.length === 0) return null;
    const people = new Map<string, string>();
    const addPerson = (name: string | undefined, address: string | undefined) => {
      const addr = address ?? (name ? this.data.findContactByName(name)?.address : undefined);
      if (!name || !addr || !/^0x[a-fA-F0-9]{40}$/.test(addr) || /^0x/i.test(name) || people.has(name.toLowerCase())) return;
      people.set(name.toLowerCase(), `- ${name}: ${addr}`);
    };
    const mentions = [...s.mentions].sort((a, b) => b.seq - a.seq);
    for (const m of mentions) addPerson(m.name, m.address);
    for (const t of [...turns].reverse()) addPerson(t.recipient?.name, t.recipient?.address);
    const lines: string[] = [];
    if (people.size > 0) lines.push("Saved contacts:", ...people.values());
    const last = [...turns].reverse().find((t) => t.amount || t.recipient) ?? turns.at(-1)!;
    const what = last.actions?.length ? last.actions.join(" + ") : last.intent.replace(/_/g, " ");
    const amount = [last.amount, last.token].filter(Boolean).join(" ");
    const to = last.recipient?.name ?? last.recipient?.address;
    lines.push(`Last state: Previous request: ${[what, amount, to ? `to ${to}` : ""].filter(Boolean).join(" ")}${last.outcome ? ` (${last.outcome.replace(/_/g, " ")})` : ""}.`);
    lines.push("Facts: Network is Sepolia. Every transfer requires a new explicit review and approval.");
    return lines.join("\n");
  }

  /**
   * Resolves a person name, relative ("my friend", "my daughter"), or pronoun ("him", "her", "them", "it")
   * into concrete { name, address, ens, relation, source }.
   */
  resolveRecipientRef(
    sessionId: string,
    rawRef: string,
  ): { name: string; address?: string; ens?: string; relation?: string; source: "address" | "ens" | "contact" | "session" } | null {
    const clean = rawRef.trim();
    if (!clean) return null;

    if (/^0x[a-fA-F0-9]{40}$/.test(clean)) {
      const known = this.data.findContactByAddress(clean);
      return { name: known?.name ?? clean, address: clean, relation: known?.relations?.[0], source: "address" };
    }
    if (/^[a-zA-Z0-9_-]{2,}(?:\.[a-zA-Z0-9_-]+)*\.(?:eth|bnb|sol|arb|base)$/i.test(clean)) {
      return { name: clean, ens: clean.toLowerCase(), source: "ens" };
    }

    const strippedRel = normalizeRelationWord(clean.replace(/^(?:my|mera|meri|mere|to|for)\s+/i, ""));

    // 1. Check contacts (matches exact name OR stored relation label!)
    const dbHit = this.data.findContactByName(clean) || this.data.findContactByName(strippedRel);
    if (dbHit) {
      return {
        name: dbHit.name,
        address: dbHit.address,
        relation: dbHit.relations?.[0],
        source: "contact",
      };
    }

    // 1b. Check own accounts ("account 2", "acc 2", "my other account")
    const acctDestM = clean.match(/^(?:account|acct|acc)\s*#?\s*(\d+)$/i);
    if (acctDestM) {
      const accounts = this.data.getAllAccounts();
      const idx = parseInt(acctDestM[1]!, 10) - 1;
      if (idx >= 0 && idx < accounts.length) {
        return { name: accounts[idx]!.name, address: accounts[idx]!.address, source: "contact" };
      }
      return { name: clean, source: "contact" };
    }
    if (/^my\s+other\s+account$/i.test(clean)) {
      const act = this.data.getActiveAccount();
      const other = this.data.getAllAccounts().find((a) => a.address !== act.address);
      if (other) return { name: other.name, address: other.address, source: "contact" };
    }

    // 2. Check session memory mentions (pronouns + relations + recent names)
    const s = this.getOrCreate(sessionId);
    const low = strippedRel.toLowerCase();

    if (/^(?:him|his|he|usko|use)$/.test(low)) {
      const m = [...s.mentions].reverse().find((x) => (x.address || x.ens) && (x.genderHint === "m" || x.genderHint === "n"));
      if (m) return { name: m.name, address: m.address, ens: m.ens, relation: m.relation, source: "session" };
    }
    if (/^(?:her|hers|she)$/.test(low)) {
      const m = [...s.mentions].reverse().find((x) => (x.address || x.ens) && (x.genderHint === "f" || x.genderHint === "n"));
      if (m) return { name: m.name, address: m.address, ens: m.ens, relation: m.relation, source: "session" };
    }
    if (/^(?:them|they|their|unko|unhe|it|that|wahi)$/.test(low)) {
      const m = [...s.mentions].reverse().find((x) => x.address || x.ens);
      if (m) return { name: m.name, address: m.address, ens: m.ens, relation: m.relation, source: "session" };
    }

    // Match by session relation or name
    const sessHit = [...s.mentions]
      .reverse()
      .find(
        (x) =>
          x.name.toLowerCase() === low ||
          (x.relation && normalizeRelationWord(x.relation) === low),
      );
    if (sessHit) {
      return {
        name: sessHit.name,
        address: sessHit.address,
        ens: sessHit.ens,
        relation: sessHit.relation,
        source: "session",
      };
    }

    // Unknown named recipient (keep name intact for clear "I don't have X saved" or tx_lookup)
    return { name: clean, source: "contact" };
  }

  resolveAccount(text: string): DemoAccount {
    const accounts = this.data.getAllAccounts();
    const numMatch = text.match(/\b(?:account|acct)\s*#?\s*(\d+)\b/i);
    if (numMatch) {
      const idx = parseInt(numMatch[1]!, 10) - 1;
      if (idx >= 0 && idx < accounts.length) return accounts[idx]!;
    }
    if (/\bsavings?\b/i.test(text) && accounts.length > 1) return accounts[1]!;
    if (/\bprimary|main\b/i.test(text) && accounts[0]) return accounts[0];
    return this.data.getActiveAccount();
  }
}
