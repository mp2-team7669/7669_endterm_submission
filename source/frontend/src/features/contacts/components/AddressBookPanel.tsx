/**
 * Figma "Address book": search, add (+), and the saved contacts with a copy button. A contact (›) opens
 * its details (address, network, added date) with Send money, Edit and Delete, and the transactions with it. Saved in the encrypted `contacts`
 * table (useContactsStore); the browser preview has no local data, so the list is empty there.
 */
import { useEffect, useRef, useState } from "react";
import { shortenAddress } from "@/components/AddressChip";
import { CopiedTag } from "@/components/CopiedTag";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { Panel } from "@/components/Panel";
import { chainLogo as baseChainLogo, chainName as baseChainName, chains as baseChains, type ChainId } from "@/lib/chains";

// Phone: the app runs on Sepolia only, and the chat only uses contacts saved on Sepolia (DECISION(contacts-chain)),
// but the shared list has mainnet networks only: a contact saved here could never be offered as a chat recipient.
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);
const SEPOLIA: ChainId = "eip155:11155111";
const chains = PHONE ? [{ id: SEPOLIA, name: "Sepolia", network: "ethereum" }, ...baseChains] : baseChains;
const chainName = (id: string) => (PHONE && id === SEPOLIA ? "Sepolia" : baseChainName(id));
const chainLogo = (id: string) => baseChainLogo(PHONE && id === SEPOLIA ? "eip155:1" : id);
const DEFAULT_CHAIN: ChainId = PHONE ? SEPOLIA : "eip155:1";
import { TxList } from "@/features/history";
import { copyText } from "@/lib/clipboard";
import { icons } from "@/lib/images";
import { square } from "@/lib/scale";
import type { Contact, ContactOrigin } from "../api";
import { useContactsStore } from "../store";
import styles from "./AddressBookPanel.module.css";

const isAddress = (text: string) => /^0x[0-9a-fA-F]{40}$/.test(text.trim());
const formatDate = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

type Editing = { mode: "add" } | { mode: "edit"; contact: Contact } | null;

/** `onSendMoney` shows "Send money" on a contact's page. */
export function AddressBookPanel({ onBack, onSendMoney }: { onBack: () => void; onSendMoney?: (contact: Contact) => void }) {
  const contacts = useContactsStore((s) => s.contacts);
  const origins = useContactsStore((s) => s.origins);
  const remove = useContactsStore((s) => s.remove);
  const confirmOrigin = useContactsStore((s) => s.confirmOrigin);
  const load = useContactsStore((s) => s.load);
  const loadError = useContactsStore((s) => s.error);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<Contact | null>(null);

  useEffect(() => {
    void load();
  }, [load]);

  const open = contacts.find((c) => c.id === openId) ?? null;
  const q = query.trim().toLowerCase();
  const shown = [...contacts].sort((a, b) => a.name.localeCompare(b.name)).filter((c) => !q || c.name.toLowerCase().includes(q) || c.address.toLowerCase().includes(q));

  return (
    <Panel variant="menu" className={styles.panel} aria-label="Address book">
      {open ? (
        <ContactDetails
          contact={open}
          origin={origins[open.id] ?? null}
          onBack={() => setOpenId(null)}
          onEdit={() => setEditing({ mode: "edit", contact: open })}
          onDelete={() => setDeleting(open)}
          onConfirm={() => confirmOrigin(open.id)}
          {...(onSendMoney ? { onSendMoney: () => onSendMoney(open) } : {})}
        />
      ) : (
        <>
          <div className={styles.header}>
            <button type="button" className={styles.back} onClick={onBack} aria-label="Back to home">
              <Icon name="back" size={24} strokeWidth={2.2} />
            </button>
            <h1 className={styles.title}>Address book</h1>
          </div>

          <div className={styles.toolbar}>
            <label className={styles.search}>
              <Icon name="search" size={18} />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search contacts" aria-label="Search contacts" />
            </label>
            <button type="button" className={styles.add} onClick={() => setEditing({ mode: "add" })} aria-label="Add contact" title="Add contact">
              <Icon name="plus" size={18} strokeWidth={2.4} />
            </button>
          </div>

          {loadError ? (
            <p className={styles.empty}>Couldn't load your contacts: {loadError}</p>
          ) : shown.length === 0 ? (
            <p className={styles.empty}>{contacts.length === 0 ? "No contacts yet. Add one with +." : `No contacts match “${query}”.`}</p>
          ) : (
            <ul className={styles.list}>
              {shown.map((c) => (
                <li key={c.id}>
                  {/* The whole row opens the contact; the copy button doesn't. */}
                  <div className={styles.row} role="button" tabIndex={0} onClick={() => setOpenId(c.id)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setOpenId(c.id))} aria-label={`Open ${c.name}`}>
                    <Avatar name={c.name} size={46} />
                    <span className={styles.name}>{c.name}</span>
                    {origins[c.id]?.confirmedAt === null && <span className={styles.unconfirmedBadge}>Not confirmed</span>}
                    {PHONE ? (
                      // Phone: the short address, copy and the network under the name, left-aligned.
                      <span className={styles.sub}>
                        <span className={styles.mono}>{shortenAddress(c.address)}</span>
                        <CopyAddress address={c.address} name={c.name} />
                        <span className={styles.chip}>{chainName(c.chainId)}</span>
                      </span>
                    ) : (
                      <span className={styles.addressGroup}>
                        <span className={styles.mono}>{shortenAddress(c.address)}</span>
                        <CopyAddress address={c.address} name={c.name} />
                      </span>
                    )}
                    <img src={icons.chevronRight} alt="" style={square(18)} draggable={false} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <ContactDialog editing={editing} onClose={() => setEditing(null)} onSaved={(id) => setOpenId(id)} />

      <Modal
        open={deleting !== null}
        onClose={() => (setDeleting(null), setDeleteError(null))}
        title={deleting ? `Delete ${deleting.name}?` : ""}
        description="This removes the contact from your address book. You can add it again later."
      >
        {deleteError && <p className={styles.error}>Not deleted: {deleteError}</p>}
        <div className={styles.dialogActions}>
          <button type="button" className={styles.dialogPrimary} onClick={() => (setDeleting(null), setDeleteError(null))} autoFocus>
            Cancel
          </button>
          <button
            type="button"
            className={styles.dialogDanger}
            onClick={() => {
              if (!deleting) return;
              remove(deleting.id).then(
                () => (setDeleting(null), setDeleteError(null), setOpenId(null)),
                (e: unknown) => setDeleteError(e instanceof Error ? e.message : String(e)),
              );
            }}
          >
            Delete
          </button>
        </div>
      </Modal>
    </Panel>
  );
}

function ContactDetails({
  contact,
  origin,
  onBack,
  onEdit,
  onDelete,
  onConfirm,
  onSendMoney,
}: {
  contact: Contact;
  origin: ContactOrigin | null;
  onBack: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onConfirm: () => Promise<ContactOrigin>;
  onSendMoney?: () => void;
}) {
  const logo = chainLogo(contact.chainId);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const unconfirmed = origin !== null && origin.confirmedAt === null;

  async function handleConfirm() {
    if (confirming) return;
    setConfirming(true);
    setConfirmError(null);
    try {
      await onConfirm();
    } catch (e) {
      setConfirmError(e instanceof Error ? e.message : String(e));
    } finally {
      setConfirming(false);
    }
  }

  return (
    <>
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={onBack} aria-label="Back to address book">
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 className={styles.title}>{contact.name}</h1>
      </div>
      <div className={styles.hero}>
        <Avatar name={contact.name} size={80} />
      </div>
      <dl className={styles.details}>
        <div className={styles.detailRow}>
          <dt>Address</dt>
          <dd className={styles.addressCell}>
            <span className={styles.fullAddress}>{contact.address}</span>
            <CopyAddress address={contact.address} name={contact.name} />
          </dd>
        </div>
        <div className={styles.detailRow}>
          <dt>Network</dt>
          <dd className={styles.network}>
            {logo && <img src={logo} alt="" style={square(18)} draggable={false} />}
            {chainName(contact.chainId)}
          </dd>
        </div>
        <div className={styles.detailRow}>
          <dt>Added</dt>
          <dd>{formatDate(contact.createdAt)}</dd>
        </div>
        {origin && (
          <div className={styles.detailRow}>
            <dt>Origin</dt>
            <dd className={unconfirmed ? styles.originUnconfirmed : undefined}>
              {unconfirmed
                ? `Added from chat${origin.addedAt !== null ? ` on ${formatDate(origin.addedAt)}` : ""}, not confirmed`
                : `Added from chat · Confirmed${origin.confirmedAt !== null ? ` on ${formatDate(origin.confirmedAt)}` : ""}`}
            </dd>
          </div>
        )}
      </dl>
      {confirmError && <p className={styles.error}>Not confirmed: {confirmError}</p>}
      <div className={styles.detailActions}>
        {onSendMoney && (
          <button type="button" className={styles.sendButton} onClick={onSendMoney}>
            <Icon name="arrowUpRight" size={16} /> Send money
          </button>
        )}
        {unconfirmed && (
          <button type="button" className={styles.confirmButton} onClick={() => void handleConfirm()} disabled={confirming}>
            <Icon name="check" size={16} /> {confirming ? "Confirming…" : "Confirm contact"}
          </button>
        )}
        <button type="button" className={styles.secondaryButton} onClick={onEdit}>
          <Icon name="pencil" size={16} /> Edit
        </button>
        <button type="button" className={styles.dangerButton} onClick={onDelete}>
          Delete
        </button>
      </div>
      <h2 className={styles.historyTitle}>Transactions with {contact.name}</h2>
      {/* Sends to them and payments from them: `recipient` is the other side of either. */}
      <TxList filter={(t) => t.details?.recipient.toLowerCase() === contact.address.toLowerCase()} emptyText={`No transactions with ${contact.name} yet.`} />
    </>
  );
}

/** Add or edit a contact: name, address (checked), network. */
function ContactDialog({ editing, onClose, onSaved }: { editing: Editing; onClose: () => void; onSaved: (id: string) => void }) {
  const add = useContactsStore((s) => s.add);
  const update = useContactsStore((s) => s.update);
  const contacts = useContactsStore((s) => s.contacts);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [chainId, setChainId] = useState<ChainId>(DEFAULT_CHAIN);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) return;
    setSaveError(null);
    const c = editing.mode === "edit" ? editing.contact : null;
    setName(c?.name ?? "");
    setAddress(c?.address ?? "");
    setChainId(c?.chainId ?? DEFAULT_CHAIN);
    // The dialog focuses its first button (the close ✕) when it opens; start in the Name field instead.
    const frame = requestAnimationFrame(() => nameRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [editing]);

  const ownId = editing?.mode === "edit" ? editing.contact.id : null;
  const nameTaken = contacts.some((c) => c.id !== ownId && c.name.trim().toLowerCase() === name.trim().toLowerCase());
  const normalizedAddress = address.trim().toLowerCase();
  const addressTaken = isAddress(address) && contacts.some((c) => c.id !== ownId && c.address.trim().toLowerCase() === normalizedAddress);
  const addressError = address.trim() && !isAddress(address) ? "Enter a 0x address with 40 hex characters." : null;
  const canSave = !saving && name.trim().length > 0 && name.trim().length <= 128 && isAddress(address) && !nameTaken && !addressTaken;

  return (
    <Modal open={editing !== null} onClose={onClose} title={editing?.mode === "edit" ? "Edit contact" : "Add contact"} showClose>
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSave) return;
          const input = { name: name.trim(), address: address.trim(), chainId };
          setSaving(true);
          setSaveError(null);
          (editing?.mode === "edit" ? update(editing.contact.id, input) : add(input))
            .then(
              (saved) => (onSaved(saved.id), onClose()),
              (err: unknown) => setSaveError(err instanceof Error ? err.message : String(err)),
            )
            .finally(() => setSaving(false));
        }}
      >
        <label className={styles.field}>
          <span>Name</span>
          <input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} maxLength={128} placeholder="e.g. Alice" autoComplete="off" />
          {nameTaken && <span className={styles.error}>You already have a contact with this name.</span>}
        </label>
        <label className={styles.field}>
          <span>Address</span>
          <input className={styles.monoInput} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="0x…" autoComplete="off" spellCheck={false} />
          {addressError && <span className={styles.error}>{addressError}</span>}
          {addressTaken && <span className={styles.error}>This account is already there.</span>}
        </label>
        <label className={styles.field}>
          <span>Network</span>
          <select value={chainId} onChange={(e) => setChainId(e.target.value as ChainId)}>
            {chains.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        {saveError && <p className={styles.error}>Not saved: {saveError}</p>}
        <button type="submit" className={styles.dialogPrimary} disabled={!canSave}>
          {editing?.mode === "edit" ? "Save" : "Add contact"}
        </button>
      </form>
    </Modal>
  );
}

/** The contact's picture in a circle, or a lavender circle with their initial when there's none. */
function Avatar({ name, size = 46 }: { name: string; size?: number }) {
  return (
    <span className={styles.avatar} style={{ ...square(size), fontSize: `max(12px, calc(${size * 0.42} * var(--u)))` }} aria-hidden="true">
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

function CopyAddress({ address, name }: { address: string; name: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <span className={styles.copyWrap}>
      <button
        type="button"
        className={styles.iconButton}
        aria-label={`Copy ${name}'s address`}
        title="Copy address"
        onClick={async (e) => {
          e.stopPropagation(); // don't open the contact
          if (await copyText(address)) setCopied(true);
        }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <img src={icons.copy} alt="" style={square(16)} draggable={false} />
      </button>
      {copied && <CopiedTag />}
    </span>
  );
}
