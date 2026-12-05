// @pipeline contacts
/**
 * Contacts from chat: what happens to each statement the extractor found
 * (docs/tasks/app-wiring-and-memory.md §4.2). Rules in order, the first match decides; an existing
 * contact is never changed, renamed or deleted from here. Every reply line is fixed text; the names
 * in it come from the user's own message or the address book. Nothing here reaches a model.
 *
 * Goal contact-approval: nothing is saved from a message. checkContactStatements runs the rules and
 * returns the statements that passed as candidates, which the app shows on an approval card;
 * saveCandidate runs every rule again on the card's exact values (the address book may have changed
 * meanwhile) and only then saves, marks the contact as added from chat, and confirms it.
 */
import { getAddress, isAddress } from "viem";
import type { RpcClient } from "../chain/rpc";
import { SEPOLIA } from "../chain/config";
import type { ContactOrigin, ContactRow, Platform } from "../platform/types";
import type { ContactStatement } from "../pipeline/prefs/contacts";
import { shortAddress } from "../pipeline/harness/prechecks/recipient";
import { isPlainAccount } from "../tx/delegator";
import { logger } from "../utils/logger";
import { cleanName } from "../pipeline/prefs/contacts";
import { nameKey, nearName } from "./nameKey";
import { confusable } from "./similarity";

export const MAX_PER_MESSAGE = 3;
export const MAX_PER_SESSION = 5;

export const contactLines = {
  invalid: "That address isn't valid.",
  ens: "I can only save a full 0x address as a contact, not an ENS name.",
  badName: "That name can't be used for a contact. Use letters, digits, spaces, dots, dashes or underscores, and not a token symbol.",
  ownAccount: "That's your own account, so I didn't save it as a contact.",
  contract: "That address is a contract, so I didn't save it.",
  cantCheck: "I couldn't check that address right now, so I didn't save it.",
  locked: "Your address book is locked, so I didn't save the contact. Unlock your local data and try again.",
  lookAlike: (name: string) => `This address looks like ${name}'s saved address but isn't the same. I didn't save it.`,
  lookAlikeOwn: "This address looks like one of your own accounts but isn't the same. I didn't save it.",
  lookAlikeHistory: "This address looks like one you've sent to or received from, but isn't the same. I didn't save it.",
  alreadySaved: (name: string) => `This account is already there (saved as ${name}).`,
  sameName: (name: string, short: string) => `You already have ${name} saved as ${short}. I didn't change it. Edit it in the Address book if they have a new address.`,
  sameAddress: (name: string) => `This account is already there (saved as ${name}).`,
  severalNamed: (name: string) => `You have more than one contact called ${name}. Tidy them up in the Address book first.`,
  nearName: (name: string, short: string) => `You already have ${name} (${short}). Is this a different person?`,
  limit: (n: number) => `I can offer ${n} of these contacts here; add the rest in the Address book.`,
  limitNone: "I can't save more contacts from this chat; add them in the Address book.",
  pending: (name: string, short: string) => `Check the card to save ${name} (${short}) to your address book.`,
  pendingNoName: (short: string) => `Check the card to name ${short} and save it to your address book.`,
  saved: (name: string, short: string) => `Saved ${name} (${short}) to your address book.`,
  expired: "That card has expired or was already used, so nothing was saved. Ask again to save the contact.",
  edit: "I can't change or delete contacts from chat. You can do that in the Address book.",
} as const;

export interface ChatContactDeps {
  contacts: Platform["contacts"];
  origins: Platform["contactOrigins"];
  /** Read RPC for eth_getCode. Null: contracts can't be checked, so nothing is saved. */
  rpc: RpcClient | null;
  /** Every address of the user's own accounts. Null: they couldn't be read, so nothing is saved. */
  ownAccounts: () => Promise<string[] | null>;
  /**
   * Addresses the user has sent to, pays on a schedule or received from (Platform.contacts.counterparties).
   * Null: they couldn't be read, so nothing is saved (a look-alike of one of them could be missed).
   */
  counterparties: () => Promise<string[] | null>;
  /** True for a verified token symbol (not allowed as a name). */
  isToken: (name: string) => boolean;
  /** The user's always_full_address safety setting: addresses in the lines are shown in full. */
  fullAddress?: boolean;
}

export interface SavedContact {
  id: string;
  name: string;
  address: string;
}

/** A contact that passed every rule and waits for the user's approval card. */
export interface ContactCandidate {
  name: string;
  /** Checksummed. */
  address: string;
  /** A soft warning for the card (a saved contact with a name that is easy to mix up). Save stays allowed. */
  warning?: string;
}

export interface ChatContactResult {
  /** Fixed lines for the reply, in statement order. */
  lines: string[];
  /** The statements that passed every rule. Nothing is saved yet. */
  candidates: ContactCandidate[];
}

export interface SaveResult {
  /** The fixed line to show: saved, or why not. */
  line: string;
  saved: SavedContact | null;
}

/** A mixed-case address must pass its EIP-55 checksum; all-lower or all-upper hex has none to check. */
function checksumOk(address: string): boolean {
  const hex = address.slice(2);
  if (hex === hex.toLowerCase() || hex === hex.toUpperCase()) return isAddress(address, { strict: false });
  return isAddress(address, { strict: true });
}

const ZERO = /^0x0{40}$/u;

function rowAddress(row: ContactRow): string | null {
  try {
    return getAddress(row.address);
  } catch {
    return null;
  }
}

/**
 * Runs the rules on the statements in order and returns the candidates that passed, with a fixed line
 * for every statement. Writes nothing. `sessionSaved` is how many contacts this chat session already
 * saved from chat (the per-session limit). Never throws.
 */
export async function checkContactStatements(statements: readonly ContactStatement[], deps: ChatContactDeps, sessionSaved: number): Promise<ChatContactResult> {
  const lines: string[] = [];
  const candidates: ContactCandidate[] = [];
  let rows: ContactRow[] | null = null;
  let own: Set<string> | null | undefined;
  let history: string[] | null | undefined;
  let editSaid = false;
  let overLimit = false;

  const loadRows = async (): Promise<ContactRow[] | null> => {
    if (rows) return rows;
    if (!deps.contacts) return null;
    try {
      rows = [...(await deps.contacts.list())];
      return rows;
    } catch {
      return null;
    }
  };

  for (const s of statements) {
    if (s.kind === "edit") {
      if (!editSaid) lines.push(contactLines.edit);
      editSaid = true;
      continue;
    }
    if (s.kind === "bad_name") {
      lines.push(contactLines.badName);
      continue;
    }
    if (s.kind === "add_invalid") {
      lines.push(s.problem === "ens" ? contactLines.ens : contactLines.invalid);
      continue;
    }
    // An empty name (a contact the second detector found without one): the address rules run now, the
    // name rules at Save with the name the user types.
    if (s.name && deps.isToken(s.name)) {
      lines.push(contactLines.badName);
      continue;
    }

    // 1. Zero address, bad checksum, or one of the user's own accounts
    if (ZERO.test(s.address) || !checksumOk(s.address)) {
      lines.push(contactLines.invalid);
      continue;
    }
    const address = getAddress(s.address);
    const short = deps.fullAddress ? address : shortAddress(address);
    if (own === undefined) {
      try {
        const list = await deps.ownAccounts();
        own = list ? new Set(list.map((a) => a.toLowerCase())) : null;
      } catch {
        own = null;
      }
    }
    if (own === null) {
      lines.push(contactLines.cantCheck);
      continue;
    }
    if (own.has(address.toLowerCase())) {
      lines.push(contactLines.ownAccount);
      continue;
    }

    // 2. A contract (eth_getCode through the read RPC)
    let code: string | null = null;
    try {
      code = deps.rpc ? await deps.rpc.request<string>("eth_getCode", [address, "latest"]) : null;
    } catch {
      code = null;
    }
    if (typeof code !== "string") {
      lines.push(contactLines.cantCheck);
      continue;
    }
    if (!isPlainAccount(code)) {
      lines.push(contactLines.contract);
      continue;
    }

    const all = await loadRows();
    if (!all) {
      lines.push(contactLines.locked);
      continue;
    }
    const withAddr = all.map((r) => ({ row: r, address: rowAddress(r) })).filter((x): x is { row: ContactRow; address: string } => x.address !== null);

    // 3. Looks like an address the user trusts but isn't it (contacts/similarity.ts: the same ends, or
    //    one or two characters off): a saved contact, one of the user's own accounts, or an address
    //    from their history. History that can't be read fails closed.
    const alike = withAddr.find((x) => confusable(x.address, address));
    if (alike) {
      lines.push(contactLines.lookAlike(alike.row.name));
      continue;
    }
    if ([...own].some((a) => confusable(a, address))) {
      lines.push(contactLines.lookAlikeOwn);
      continue;
    }
    if (history === undefined) {
      try {
        history = await deps.counterparties();
      } catch {
        history = null;
      }
    }
    if (history === null) {
      lines.push(contactLines.cantCheck);
      continue;
    }
    if (history.some((a) => confusable(a, address))) {
      lines.push(contactLines.lookAlikeHistory);
      continue;
    }

    const sepolia = withAddr.filter((x) => x.row.chainId === SEPOLIA);
    const key = nameKey(s.name);
    const sameName = s.name ? sepolia.filter((x) => nameKey(x.row.name) === key) : [];
    const sameAddr = sepolia.filter((x) => x.address === address);

    // 4. Same name and same address
    const both = sameName.find((x) => x.address === address);
    if (both) {
      lines.push(contactLines.alreadySaved(both.row.name));
      continue;
    }
    // 5. Same name (one contact), different address: not changed
    if (sameName.length === 1) {
      lines.push(contactLines.sameName(sameName[0]!.row.name, deps.fullAddress ? sameName[0]!.address : shortAddress(sameName[0]!.address)));
      continue;
    }
    // 6. Same address, different name: not renamed
    if (sameAddr.length) {
      lines.push(contactLines.sameAddress(sameAddr[0]!.row.name));
      continue;
    }
    // 7. The name matches several contacts
    if (sameName.length > 1) {
      lines.push(contactLines.severalNamed(sameName[0]!.row.name));
      continue;
    }
    // A saved contact with a name that is easy to mix up: a warning on the card, not a refusal
    const near = s.name ? sepolia.find((x) => !x.row.id.startsWith("pending-") && nearName(x.row.name, s.name)) : undefined;
    const warning = near ? contactLines.nearName(near.row.name, deps.fullAddress ? near.address : shortAddress(near.address)) : null;
    // 8. Limits: per message and per chat session
    if (candidates.length >= MAX_PER_MESSAGE || sessionSaved + candidates.length >= MAX_PER_SESSION) {
      overLimit = true;
      continue;
    }
    // 9. A candidate for the approval card. Later statements in this message see it as if saved.
    all.push({ id: `pending-${candidates.length}`, name: s.name, address, chainId: SEPOLIA, createdAt: 0, updatedAt: 0 });
    candidates.push({ name: s.name, address, ...(warning ? { warning } : {}) });
    lines.push(s.name ? contactLines.pending(s.name, short) : contactLines.pendingNoName(short));
  }
  if (overLimit) lines.push(candidates.length ? contactLines.limit(candidates.length) : contactLines.limitNone);
  return { lines, candidates };
}

/**
 * The user pressed Save on a card: every rule runs again on exactly these values (a name the user
 * edited goes through the name rules too), against the address book, accounts and history as they are
 * now. Only then is the contact saved, marked as added from chat, and confirmed. Never throws.
 */
export async function saveCandidate(candidate: ContactCandidate, deps: ChatContactDeps, sessionSaved: number): Promise<SaveResult> {
  const name = cleanName(candidate.name);
  if (!name) return { line: contactLines.badName, saved: null };
  const checked = await checkContactStatements([{ kind: "add", name, address: candidate.address, clause: 0 }], deps, sessionSaved);
  const ok = checked.candidates[0];
  if (!ok) return { line: checked.lines[0] ?? contactLines.cantCheck, saved: null };
  let row: ContactRow;
  try {
    row = await deps.contacts!.add(ok.name, ok.address, SEPOLIA);
  } catch {
    return { line: contactLines.locked, saved: null };
  }
  // The contact is saved; a missing mark or confirmation only changes how cards describe it later.
  // No names or addresses are logged.
  if (deps.origins) {
    try {
      await deps.origins.mark(row.id);
      if (deps.origins.confirm) await deps.origins.confirm(row.id);
    } catch {
      logger.warn("contact origin could not be marked or confirmed");
    }
  }
  return { line: contactLines.saved(row.name, deps.fullAddress ? ok.address : shortAddress(ok.address)), saved: { id: row.id, name: row.name, address: ok.address } };
}

/** The "added from chat, not confirmed" note for a review card's recipient, or null. */
export interface RecipientOrigin {
  name: string;
  /** Full, checksummed. */
  address: string;
  /** Unix ms; null if the row's time couldn't be read. */
  addedAt: number | null;
}

export async function recipientOrigin(address: string, contacts: Platform["contacts"], origins: Platform["contactOrigins"]): Promise<RecipientOrigin | null> {
  if (!contacts || !origins) return null;
  try {
    const [rows, marks] = await Promise.all([contacts.list(), origins.list()]);
    const unconfirmed = new Map<string, ContactOrigin>(marks.filter((m) => m.confirmedAt === null).map((m) => [m.contactId, m]));
    const target = getAddress(address);
    for (const r of rows) {
      const mark = unconfirmed.get(r.id);
      if (mark && r.chainId === SEPOLIA && rowAddress(r) === target) return { name: r.name, address: target, addedAt: mark.addedAt };
    }
    return null;
  } catch {
    return null;
  }
}
