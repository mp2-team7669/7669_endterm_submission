/**
 * The reply when a send's recipient can't be found, in words that fit what the user wrote: a `.eth`
 * name the wallet couldn't confirm, a name with another ending (PAWS reads only `.eth`), a near-miss
 * like "kabir.ens", or a contact name that isn't saved. Fixed text around the name the user typed;
 * nothing from a model.
 */

import { nearNameDistance } from "../../contacts/nameKey";

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface ContactRef {
  name: string;
  address: string;
}

/** `name`: the recipient as resolved from the request; `message`: the user's message as typed. */
export function recipientNotFound(name: string, message: string): string {
  const n = name.trim();
  const unconfirmed = (ens: string) =>
    `I couldn't confirm an address for ${ens} on Sepolia. The name may have no address set, or the lookup didn't finish. Try again in a moment.`;
  if (/\.eth$/i.test(n)) return unconfirmed(n);
  if (/^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.[a-z]{2,}$/i.test(n)) {
    return `PAWS reads only .eth names, so it can't use ${n}. Use a .eth name or paste the 0x address.`;
  }
  const ending = n ? new RegExp(`(?:^|[^a-z0-9_-])${escapeRe(n)}\\.([a-z]{2,10})\\b`, "i").exec(message)?.[1] : undefined;
  if (ending?.toLowerCase() === "eth") return unconfirmed(`${n}.${ending}`);
  if (ending) return `ENS names end in .eth. Did you mean ${n}.eth?`;
  return `Contact "${n}" was not found in your saved contacts.`;
}

/** Up to three saved contacts a plain name is easy to mistype as. */
const MAX_SUGGESTIONS = 3;

const isPlainContactName = (name: string) => /^\p{L}[\p{L}\p{M}\p{N}' -]*$/u.test(name);

const wholeWordPattern = (name: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(name)}(?![\\p{L}\\p{N}_])`, "giu");

const formatContactList = (contacts: readonly ContactRef[]) => {
  const list = contacts.map((c) => `${c.name} (${c.address.slice(0, 6)}…${c.address.slice(-4)})`);
  return list.length === 1 ? list[0]! : `${list.slice(0, -1).join(", ")} or ${list.at(-1)}`;
};

/** Saved contacts closest to a plain typed name (sorted by edit distance, capped at MAX_SUGGESTIONS). */
export function nearContactMatches(name: string, contacts: readonly ContactRef[]): ContactRef[] {
  const n = name.trim();
  if (!isPlainContactName(n)) return [];
  const scored: { contact: ContactRef; dist: number; index: number }[] = [];
  contacts.forEach((contact, index) => {
    const dist = nearNameDistance(contact.name, n);
    if (dist !== null) scored.push({ contact, dist, index });
  });
  scored.sort((a, b) => a.dist - b.dist || a.index - b.index);
  return scored.slice(0, MAX_SUGGESTIONS).map((s) => s.contact);
}

/**
 * A name that isn't saved but is one or two edits from saved contacts ("Rohna" → "Kabir", contacts/nameKey.ts
 * `nearName`): the reply asks which one was meant, with the address, and each suggestion is the user's own message
 * with that contact's name in place of the typed one, for the composer. Nothing is chosen for the user: the corrected
 * message runs the whole pipeline again. Null when no contact is near, or the name isn't a plain name.
 */
export function nearContactSuggestion(
  name: string,
  message: string,
  contacts: readonly ContactRef[],
  mode: "send" | "lookup" = "send",
): { text: string; prompts: string[] } | null {
  const n = name.trim();
  const near = nearContactMatches(n, contacts);
  if (!near.length) return null;
  const action =
    mode === "lookup"
      ? "Pick the suggestion to look it up, or check your saved contacts."
      : "Pick the suggestion to check it before sending, or paste the 0x address.";
  return {
    text: `Contact "${n}" isn't saved. Did you mean ${formatContactList(near)}? ${action}`,
    prompts: wholeWordPattern(n).test(message) ? near.map((c) => message.replace(wholeWordPattern(n), () => c.name)) : [],
  };
}

/**
 * Near-contact suggestions for a split send with one or more missing recipient names.
 * Delegates to `nearContactSuggestion` for a single missing name; for multiple missing names,
 * returns null if none match any saved contact so the caller falls back to `recipient.missing_in_split`.
 */
export function nearSplitContactSuggestion(
  missingNames: readonly string[],
  message: string,
  contacts: readonly ContactRef[],
): { text: string; prompts: string[] } | null {
  const unique = [...new Set(missingNames.map((m) => m.trim()).filter(Boolean))];
  if (!unique.length) return null;
  if (unique.length === 1) return nearContactSuggestion(unique[0]!, message, contacts);

  const entries = unique.map((missing) => ({ missing, near: nearContactMatches(missing, contacts) }));
  if (!entries.some((e) => e.near.length > 0)) return null;

  const details = entries.map((e) =>
    e.near.length > 0 ? `"${e.missing}" (did you mean ${formatContactList(e.near)}?)` : `"${e.missing}" (not saved)`,
  );

  let prompts: string[] = [];
  if (entries.every((e) => e.near.length > 0 && wholeWordPattern(e.missing).test(message))) {
    let candidates = [message];
    for (const e of entries) {
      const next: string[] = [];
      for (const base of candidates) {
        for (const c of e.near) {
          next.push(base.replace(wholeWordPattern(e.missing), () => c.name));
          if (next.length >= MAX_SUGGESTIONS) break;
        }
        if (next.length >= MAX_SUGGESTIONS) break;
      }
      candidates = next;
    }
    prompts = candidates.slice(0, MAX_SUGGESTIONS);
  }

  const tail = prompts.length
    ? "Pick a suggestion to check before sending, or paste the 0x addresses."
    : "Please add them or paste their 0x addresses.";
  return {
    text: `Could not find saved wallet addresses for: ${details.join("; ")}. ${tail}`,
    prompts,
  };
}
