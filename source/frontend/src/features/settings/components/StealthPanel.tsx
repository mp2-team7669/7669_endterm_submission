// @pipeline ui
/**
 * Settings → Stealth addresses: your meta-address (copy it, or publish it so contacts can pay you
 * privately), a scan for payments sent to you, and the addresses it found with a Sweep to move each
 * balance to a saved contact or, with an explicit warning, to one of your own accounts.
 * Everything is checked and signed in Rust; this screen only shows state and collects the PIN.
 */
import { useCallback, useEffect, useState } from "react";
import { CopiedTag } from "@/components/CopiedTag";
import { Modal } from "@/components/Modal";
import { PinInput, PIN_LENGTH } from "@/components/PinInput";
import { copyText } from "@/lib/clipboard";
import { useContactsStore } from "@/features/contacts";
import { walletApi } from "@/features/wallet";
import { ethFromWei, registerStealth, stealthList, stealthMeta, stealthScan, sweepStealth, type StealthFound, type StealthMeta } from "../stealthApi";
import styles from "./StealthPanel.module.css";

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

type Dialog = { kind: "register" } | { kind: "sweep"; found: StealthFound };

export function StealthPanel({ wallet, ownAccounts }: { wallet: string; ownAccounts: { name: string; address: string }[] }) {
  const contacts = useContactsStore((s) => s.contacts);
  const loadContacts = useContactsStore((s) => s.load);
  const [meta, setMeta] = useState<StealthMeta | null>(null);
  const [found, setFound] = useState<StealthFound[]>([]);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [highGasWarning, setHighGasWarning] = useState("");

  const refresh = useCallback(async () => {
    setError("");
    try {
      setMeta(await stealthMeta(wallet));
      setFound((await stealthList(wallet)).found);
    } catch (e) {
      setError(walletApi.errorMessage(e));
    }
  }, [wallet]);

  useEffect(() => {
    void refresh();
    void loadContacts();
  }, [refresh, loadContacts]);

  async function scan() {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const r = await stealthScan(wallet);
      setNote(
        `Scanned blocks ${r.from}–${r.to}: ${r.found === 0 ? "no new payments" : `${r.found} new payment${r.found === 1 ? "" : "s"}`}.${r.done ? "" : " There are more blocks; scan again."}`,
      );
      setFound((await stealthList(wallet)).found);
    } catch (e) {
      setError(walletApi.errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (meta && (await copyText(meta.meta))) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <div className={styles.panel}>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {note && (
        <p className={styles.note} role="status">
          {note}
        </p>
      )}

      <div className={styles.block}>
        <strong>Your stealth address</strong>
        {meta ? (
          <>
            <code className={styles.meta}>{meta.meta}</code>
            <div className={styles.actions}>
              <button type="button" className={styles.button} onClick={() => void copy()}>
                Copy
              </button>
              {copied && <CopiedTag />}
              {!meta.registered && (
                <button type="button" className={styles.primary} disabled={busy} onClick={() => setDialog({ kind: "register" })}>
                  Publish it
                </button>
              )}
            </div>
            <p className={styles.help}>
              {meta.registered
                ? "Published: contacts who turn on Stealth payments can pay you at a fresh address each time."
                : meta.registeredOther
                  ? "A different stealth address is published for your main account. Publishing replaces what senders find."
                  : "Not published yet. Publishing ties this address to your main account on the public registry; the payments you receive stay unlinked."}
            </p>
          </>
        ) : (
          !error && <p className={styles.help}>Loading…</p>
        )}
      </div>

      <div className={styles.block}>
        <strong>Payments sent to you</strong>
        <div className={styles.actions}>
          <button type="button" className={styles.button} disabled={busy || !meta} onClick={() => void scan()}>
            {busy ? "Scanning…" : "Scan for payments"}
          </button>
        </div>
        {found.length === 0 ? (
          <p className={styles.help}>Nothing found yet. Scan after someone has paid you.</p>
        ) : (
          <ul className={styles.list}>
            {found.map((f) => (
              <li key={f.address} className={styles.item}>
                <span className={styles.itemText}>
                  <code>{short(f.address)}</code>
                  <span className={styles.help}>
                    {f.spent && BigInt(f.balanceWei) === 0n ? "Spent" : `${ethFromWei(f.balanceWei)} ETH`} · block {f.block}
                  </span>
                </span>
                <button type="button" className={styles.button} disabled={BigInt(f.balanceWei) === 0n} onClick={() => setDialog({ kind: "sweep", found: f })}>
                  Sweep
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className={styles.hint}>
          Money sent to a payment request&apos;s one-time receiving address also waits here until swept.
        </p>
      </div>

      {dialog?.kind === "register" && (
        <PinDialog
          title="Publish your stealth address"
          description="This ties the address to your main account on the public registry. Payments you receive stay unlinked."
          action={highGasWarning ? "Continue anyway" : "Publish"}
          onCancel={() => {
            setHighGasWarning("");
            setDialog(null);
          }}
          onApprove={async (pin) => {
            try {
              await registerStealth(wallet, pin, Boolean(highGasWarning));
              setHighGasWarning("");
              setDialog(null);
              setNote("Published. It can take a block or two to show up.");
              await refresh();
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              if (/unexpectedly much gas|cost more than 0\.002 ETH/i.test(msg)) {
                setHighGasWarning(msg);
                throw new Error("High gas warning: re-enter your PIN and click Continue anyway to publish with a higher gas limit.");
              }
              throw e;
            }
          }}
        >
          {highGasWarning && (
            <p className={styles.notice} role="alert">
              <strong>Warning:</strong> {highGasWarning}
            </p>
          )}
        </PinDialog>
      )}
      {dialog?.kind === "sweep" && (
        <SweepDialog
          found={dialog.found}
          contacts={contacts.map((c) => ({ name: c.name, address: c.address }))}
          ownAccounts={ownAccounts}
          onCancel={() => setDialog(null)}
          onApprove={async (to, linkOk, pin) => {
            const r = await sweepStealth(wallet, dialog.found.address, to, linkOk, pin);
            setDialog(null);
            setNote(`Swept ${ethFromWei(r.valueWei)} ETH (${r.status}).`);
            await refresh();
          }}
        />
      )}
    </div>
  );
}

/** A PIN prompt: the PIN is cleared as soon as it is submitted, right or wrong. */
function PinDialog({
  title,
  description,
  action,
  children,
  disabled = false,
  onCancel,
  onApprove,
}: {
  title: string;
  description: string;
  action: string;
  children?: React.ReactNode;
  disabled?: boolean;
  onCancel: () => void;
  onApprove: (pin: string) => Promise<void>;
}) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    if (pin.length !== PIN_LENGTH || busy || disabled) return;
    const entered = pin;
    setPin("");
    setBusy(true);
    setError("");
    try {
      await onApprove(entered);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onCancel} title={title} description={description} size="md" showClose>
      <div className={styles.dialog}>
        {children}
        <PinInput label="PIN" value={pin} onChange={setPin} autoFocus invalid={Boolean(error)} onComplete={() => void submit()} />
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <button type="button" className={styles.button} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className={styles.primary} disabled={busy || disabled || pin.length !== PIN_LENGTH} onClick={() => void submit()}>
            {busy ? "Working…" : action}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function SweepDialog({
  found,
  contacts,
  ownAccounts,
  onCancel,
  onApprove,
}: {
  found: StealthFound;
  contacts: { name: string; address: string }[];
  ownAccounts: { name: string; address: string }[];
  onCancel: () => void;
  onApprove: (to: string, linkOk: boolean, pin: string) => Promise<void>;
}) {
  const [to, setTo] = useState("");
  const [linkOk, setLinkOk] = useState(false);
  const own = ownAccounts.some((a) => a.address.toLowerCase() === to.toLowerCase());
  const ready = Boolean(to) && (!own || linkOk);

  return (
    <PinDialog
      title="Sweep a stealth address"
      description={`Moves all ${ethFromWei(found.balanceWei)} ETH from ${short(found.address)}, minus the network fee.`}
      action="Sweep"
      disabled={!ready}
      onCancel={onCancel}
      onApprove={(pin) => onApprove(to, own && linkOk, pin)}
    >
      <label className={styles.field}>
        Send to
        <select className={styles.select} value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Choose…</option>
          {contacts.length > 0 && (
            <optgroup label="Saved contacts">
              {contacts.map((c) => (
                <option key={c.address} value={c.address}>
                  {c.name} ({short(c.address)})
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="My accounts">
            {ownAccounts.map((a) => (
              <option key={a.address} value={a.address}>
                {a.name} ({short(a.address)})
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      {own && (
        <label className={styles.check}>
          <input type="checkbox" checked={linkOk} onChange={(e) => setLinkOk(e.target.checked)} />
          <span>I understand this publicly links this stealth address to my own account.</span>
        </label>
      )}
    </PinDialog>
  );
}
