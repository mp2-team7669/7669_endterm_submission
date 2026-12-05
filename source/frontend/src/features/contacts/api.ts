/**
 * The address book in the encrypted local database (`contacts` table, src-tauri/schema/001_local_storage.sql),
 * through the Rust commands in src-tauri/src/commands/contacts.rs. The only file here that calls native().
 * Every call needs local data to be unlocked.
 */
import { isTauri } from "@tauri-apps/api/core";
import type { ChainId } from "@/lib/chains";
import { native } from "@/lib/backend";

/** One saved contact: the address as 0x hex, times as Unix ms (UTC). */
export interface Contact {
  id: string;
  name: string;
  address: string;
  chainId: ChainId;
  createdAt: number;
  updatedAt: number;
}

export interface ContactInput {
  name: string;
  address: string;
  chainId: ChainId;
}

export interface ContactOrigin {
  contactId: string;
  source: string;
  addedAt: number | null;
  confirmedAt: number | null;
}

/** The browser preview has no local database: an empty address book there. */
export const hasLocalData = () => isTauri();

export const listContacts = () => native<Contact[]>("list_contacts");
export const addContact = (c: ContactInput) => native<Contact>("add_contact", { ...c });
export const updateContact = (id: string, c: ContactInput) => native<Contact>("update_contact", { id, ...c });
export const deleteContact = (id: string) => native<boolean>("delete_contact", { id });
export const listContactOrigins = () => native<ContactOrigin[]>("contact_origin_list");
export const confirmContactOrigin = (contactId: string) => native<ContactOrigin>("contact_origin_confirm", { contactId });
