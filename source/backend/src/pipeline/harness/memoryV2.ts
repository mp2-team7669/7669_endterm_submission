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
import { realData as defaultRealData, type RealData, type V2Account as DemoAccount, type V2Contact as DemoContact } from "./realData";

export interface SessionPersonMention {
  seq: number;
  turn: number;
  name: string;
  relation?: string;
  address?: string;
  ens?: string;
  genderHint?: "m" | "f" | "n";
}

export interface SessionStateV2 {
  sessionId: string;
  turnCount: number;
  mentions: SessionPersonMention[];
  lastToken?: string;
  lastTxHash?: string;
  lastAmount?: string;
  lastIntent?: string;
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
  ) {
    const s = this.getOrCreate(sessionId);
    s.turnCount += 1;
    s.lastIntent = intent;

    if (tagger.entities.tokensSrc.length > 0) {
      s.lastToken = tagger.entities.tokensSrc[0];
    }
    if (tagger.entities.amounts.length > 0) {
      s.lastAmount = tagger.entities.amounts[tagger.entities.amounts.length - 1];
    }
    if (tagger.entities.txHashes.length > 0) {
      s.lastTxHash = tagger.entities.txHashes[0];
    }

    const addMention = (m: Omit<SessionPersonMention, "seq" | "turn">) => {
      s.mentions.push({ seq: s.mentions.length + 1, turn: s.turnCount, ...m });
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
