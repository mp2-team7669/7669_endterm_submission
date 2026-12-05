/**
 * The reply when a send's recipient can't be found, in words that fit what the user wrote: a `.eth`
 * name the wallet couldn't confirm, a name with another ending (PAWS reads only `.eth`), a near-miss
 * like "kabir.ens", or a contact name that isn't saved. Fixed text around the name the user typed;
 * nothing from a model.
 */

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
