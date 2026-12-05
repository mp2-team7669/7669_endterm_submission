import { create } from "zustand";
import * as api from "./api";
import type { Contact, ContactInput, ContactOrigin } from "./api";

interface ContactsState {
  contacts: Contact[];
  origins: Record<string, ContactOrigin>;
  /** Why the list couldn't be read (e.g. local data is locked); null when it loaded. */
  error: string | null;
  load: () => Promise<void>;
  add: (input: ContactInput) => Promise<Contact>;
  update: (id: string, input: ContactInput) => Promise<Contact>;
  remove: (id: string) => Promise<void>;
  confirmOrigin: (contactId: string) => Promise<ContactOrigin>;
}

const message = (e: unknown) => (e instanceof Error ? e instanceof Error ? e.message : String(e) : String(e));

/**
 * The address book, shared by the Address book screen and Send's "To" suggestions. Read from and
 * saved to the encrypted `contacts` table; the list here is only what was last read back.
 */
export const useContactsStore = create<ContactsState>()((set) => ({
  contacts: [],
  origins: {},
  error: null,
  load: async () => {
    if (!api.hasLocalData()) return set({ contacts: [], origins: {}, error: null });
    try {
      const [contacts, originRows] = await Promise.all([api.listContacts(), api.listContactOrigins().catch(() => [] as ContactOrigin[])]);
      const origins: Record<string, ContactOrigin> = {};
      for (const o of originRows) origins[o.contactId] = o;
      set({ contacts, origins, error: null });
    } catch (e) {
      set({ contacts: [], origins: {}, error: message(e) });
    }
  },
  add: async (input) => {
    const contact = await api.addContact(input);
    set((s) => ({ contacts: [...s.contacts, contact] }));
    return contact;
  },
  update: async (id, input) => {
    const contact = await api.updateContact(id, input);
    set((s) => ({ contacts: s.contacts.map((c) => (c.id === id ? contact : c)) }));
    return contact;
  },
  remove: async (id) => {
    await api.deleteContact(id);
    set((s) => {
      const nextOrigins = { ...s.origins };
      delete nextOrigins[id];
      return { contacts: s.contacts.filter((c) => c.id !== id), origins: nextOrigins };
    });
  },
  confirmOrigin: async (contactId) => {
    const updated = await api.confirmContactOrigin(contactId);
    set((s) => ({ origins: { ...s.origins, [contactId]: updated } }));
    return updated;
  },
}));

/** Mittens' starter prompts on this screen. */
export const addressBookPrompts = ["How do I add a contact?", "How do I edit a saved contact?", "Can I delete a contact?", "How do I copy a wallet address?", "Can two contacts share the same address?", "Can I save multiple addresses for one contact?"];
