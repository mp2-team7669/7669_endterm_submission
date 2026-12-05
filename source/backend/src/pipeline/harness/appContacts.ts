/**
 * Contacts from chat: checking them and, after the user's approval card, saving them
 * (docs/tasks/app-wiring-and-memory.md Phase 2; user decisions 2026-11-24; goal contact-approval).
 * The background preference job (prefs/background.ts) calls checkContacts after its whole-message
 * checks (appGate.ts); the app agent calls saveContact when the user presses Save on a card. The
 * turn only has the contact clauses removed from its text
 * (prefs/clauses.ts), so "save Rahul as 0x…" isn't misread as a swap.
 *
 * Why not the classifier: it has no add-contact intent (DECISION(contact-intent)).
 * Only the user's own message is read. Names and addresses never reach a model.
 */
import { createPlatformRpcClient } from "../../chain/readRpc";
import { checkContactStatements, saveCandidate, type ChatContactDeps, type ChatContactResult, type ContactCandidate, type SaveResult } from "../../contacts/fromChat";
import type { Platform } from "../../platform/types";
import type { HarnessContext } from "../../schemas/harness";
import type { ContactStatement } from "../prefs/contacts";
import { verifiedToken } from "./prechecks/facts";

async function ownAccounts(platform: Platform, ctx: HarnessContext | undefined): Promise<string[] | null> {
  let wallets;
  try {
    wallets = await platform.wallet.listWallets();
  } catch {
    return null;
  }
  const out = wallets.flatMap((w) => (Array.isArray(w.accounts) ? w.accounts.map((a) => a.address) : []));
  if (platform.wallet.unlockedAddresses) {
    try {
      out.push(...(await platform.wallet.unlockedAddresses()));
    } catch {
      // PIN-protected wallets that are locked can't be listed; the Rust list and ctx still count
    }
  }
  if (ctx?.from) out.push(ctx.from);
  return out;
}

/** The rules' dependencies over the platform (contacts/fromChat.ts). */
function contactDeps(platform: Platform, opts: { ctx?: HarnessContext; fullAddress?: boolean }): ChatContactDeps {
  let rpc = null;
  try {
    rpc = createPlatformRpcClient(platform.rpc);
  } catch {
    rpc = null;
  }
  return {
    contacts: platform.contacts,
    origins: platform.contactOrigins,
    rpc,
    ownAccounts: () => ownAccounts(platform, opts.ctx),
    counterparties: async () => (platform.contacts?.counterparties ? await platform.contacts.counterparties() : null),
    isToken: (name) => verifiedToken(name) !== null,
    ...(opts.fullAddress ? { fullAddress: true } : {}),
  };
}

/** Checks the contact statements (rules in contacts/fromChat.ts): fixed lines and the candidates for cards. Saves nothing. Never throws. */
export async function checkContacts(
  platform: Platform,
  statements: readonly ContactStatement[],
  opts: { ctx?: HarnessContext; sessionSaved: number; fullAddress?: boolean },
): Promise<ChatContactResult> {
  return checkContactStatements(statements, contactDeps(platform, opts), opts.sessionSaved);
}

/** The user approved a card: every rule again, then save, mark and confirm. Never throws. */
export async function saveContact(
  platform: Platform,
  candidate: ContactCandidate,
  opts: { ctx?: HarnessContext; sessionSaved: number; fullAddress?: boolean },
): Promise<SaveResult> {
  return saveCandidate(candidate, contactDeps(platform, opts), opts.sessionSaved);
}
