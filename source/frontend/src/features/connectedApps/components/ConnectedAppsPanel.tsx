/**
 * Figma "Connected apps": the dapps this account is connected to, each with its network, Disconnect /
 * Connect, and an expandable details row (site, connected since, network, what the app can do).
 * UI only: connecting, disconnecting and switching networks change local state, nothing reaches the backend.
 */
import { useState } from "react";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { Panel } from "@/components/Panel";
import { appNetworks, type ConnectedApp } from "../mockData";
import { useConnectedAppsStore } from "../store";
import styles from "./ConnectedAppsPanel.module.css";

const notWired = (what: string) => console.info(`[ui-only] ${what} is not connected yet`);
// Phone wireframe puts "Disconnect all" below the list instead of in the header.
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

type Confirm = { kind: "one"; app: ConnectedApp } | { kind: "all" } | null;

export function ConnectedAppsPanel({ onBack }: { onBack: () => void }) {
  const { apps, update, disconnectAll } = useConnectedAppsStore();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [adding, setAdding] = useState(false);

  const anyConnected = apps.some((a) => a.connected);
  const disconnectAllButton = (
    <button type="button" className={styles.disconnectAll} disabled={!anyConnected} onClick={() => setConfirm({ kind: "all" })}>
      Disconnect all
    </button>
  );

  return (
    <Panel variant="menu" className={styles.panel} aria-label="Connected apps">
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={onBack} aria-label="Back to home">
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 className={styles.title}>Connected apps</h1>
        {!PHONE && disconnectAllButton}
      </div>

      <ul className={styles.list}>
        {apps.map((app) => {
          const open = expandedId === app.id;
          return (
            <li key={app.id} className={styles.card} data-open={open}>
              {/* The whole row opens / closes the details; the chevron is the keyboard-accessible control (its click bubbles here). */}
              <div className={styles.row} onClick={() => setExpandedId(open ? null : app.id)}>
                <img className={styles.logo} src={app.logo} alt="" draggable={false} />
                <span className={styles.nameBlock}>
                  <span className={styles.name}>{app.name}</span>
                  <span className={styles.status} data-connected={app.connected}>
                    {app.connected ? "Connected" : "Not connected"}
                  </span>
                </span>
                <span className={styles.network}>{app.network}</span>
                {app.connected ? (
                  <button
                    type="button"
                    className={styles.disconnect}
                    onClick={(e) => {
                      e.stopPropagation(); // don't also toggle the details
                      setConfirm({ kind: "one", app });
                    }}
                  >
                    Disconnect
                  </button>
                ) : (
                  <button
                    type="button"
                    className={styles.connect}
                    onClick={(e) => {
                      e.stopPropagation();
                      update(app.id, { connected: true, connectedSince: today() });
                    }}
                  >
                    Connect
                  </button>
                )}
                <button
                  type="button"
                  className={styles.chevron}
                  aria-expanded={open}
                  aria-controls={`app-details-${app.id}`}
                  aria-label={open ? `Hide ${app.name} details` : `Show ${app.name} details`}
                >
                  <Icon name="chevronDown" size={18} strokeWidth={2.2} />
                </button>
              </div>

              {open && (
                <div className={styles.details} id={`app-details-${app.id}`}>
                  <div className={styles.detailsTop}>
                    <button type="button" className={styles.visit} onClick={() => notWired(`open ${app.url}`)}>
                      Visit site <Icon name="arrowUpRight" size={16} strokeWidth={2.2} />
                    </button>
                    <span>{app.connected ? `Connected since ${app.connectedSince}` : "Not connected"}</span>
                  </div>
                  <label className={styles.networkField}>
                    <span className={styles.fieldLabel}>Network</span>
                    <span className={styles.selectWrap}>
                      <select value={app.network} onChange={(e) => update(app.id, { network: e.target.value })}>
                        {appNetworks.map((n) => (
                          <option key={n}>{n}</option>
                        ))}
                      </select>
                      <Icon name="chevronDown" size={14} strokeWidth={2.4} />
                    </span>
                  </label>
                  <div>
                    <p className={styles.fieldLabel}>What this app can do</p>
                    <ul className={styles.permissions}>
                      {app.permissions.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <button type="button" className={styles.add} onClick={() => setAdding(true)}>
        <Icon name="plus" size={16} strokeWidth={2.4} /> Add connection
      </button>
      {PHONE && disconnectAllButton}

      <Modal
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm?.kind === "one" ? `Disconnect ${confirm.app.name}?` : "Disconnect all apps?"}
        description={
          confirm?.kind === "one"
            ? `${confirm.app.name} won't see your address or be able to ask for approvals until you connect again.`
            : "None of these apps will see your address or be able to ask for approvals until you connect again."
        }
      >
        <div className={styles.dialogActions}>
          <button type="button" className={styles.dialogCancel} onClick={() => setConfirm(null)} autoFocus>
            Cancel
          </button>
          <button
            type="button"
            className={styles.dialogConfirm}
            onClick={() => {
              if (confirm?.kind === "one") update(confirm.app.id, { connected: false });
              else disconnectAll();
              setConfirm(null);
            }}
          >
            Disconnect
          </button>
        </div>
      </Modal>

      <AddConnectionDialog open={adding} onClose={() => setAdding(false)} />
    </Panel>
  );
}

function AddConnectionDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [link, setLink] = useState("");
  return (
    <Modal open={open} onClose={onClose} title="Add connection" showClose description="Paste a WalletConnect link or QR code text from the app you want to connect.">
      <label className={styles.linkField}>
        <span className="visually-hidden">WalletConnect link</span>
        <input value={link} onChange={(e) => setLink(e.target.value)} placeholder="wc:…" autoComplete="off" autoFocus />
      </label>
      <p className={styles.note}>Connecting new apps isn't wired up in the UI-only build yet.</p>
      <button
        type="button"
        className={styles.primary}
        disabled={!link.trim()}
        onClick={() => {
          notWired("WalletConnect pairing");
          setLink("");
          onClose();
        }}
      >
        Connect
      </button>
    </Modal>
  );
}

const today = () => new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
