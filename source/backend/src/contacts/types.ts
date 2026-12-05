/**
 * The address book as the harness sees it (docs/tasks/harness-pipeline.md, step 5 and WP3).
 *
 * DECISION(contacts-source): contacts will come from the encrypted database (the DB teammate). Until
 * then there is only the in-memory implementation (empty in the harness). The plain JSON file store
 * was removed on purpose (2026-11-24): no address book is better than an unencrypted one.
 * Contact names are shown to the user only; they never go to a model (toLlm() masks them).
 */

export interface Contact {
  /** As the user saved it, e.g. "Rahul". */
  name: string;
  /** EIP-55 checksummed. */
  address: string;
}

export interface Contacts {
  /** Case-insensitive exact name match. Zero, one or several contacts. */
  findByName(name: string): Promise<Contact[]>;
  /** The contact saved with this address (any case), or null. */
  findByAddress(address: string): Promise<Contact | null>;
  list(): Promise<Contact[]>;
}

/** Contacts held in memory: tests, and the worker until the real source lands. */
export class MemoryContacts implements Contacts {
  private readonly contacts: readonly Contact[];

  constructor(contacts: readonly Contact[] = []) {
    this.contacts = contacts.map((c) => ({ ...c }));
  }

  async findByName(name: string): Promise<Contact[]> {
    const n = name.trim().toLowerCase();
    return this.contacts.filter((c) => c.name.trim().toLowerCase() === n).map((c) => ({ ...c }));
  }

  async findByAddress(address: string): Promise<Contact | null> {
    const a = address.toLowerCase();
    const c = this.contacts.find((x) => x.address.toLowerCase() === a);
    return c ? { ...c } : null;
  }

  async list(): Promise<Contact[]> {
    return this.contacts.map((c) => ({ ...c }));
  }
}
