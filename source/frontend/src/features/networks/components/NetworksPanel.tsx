/**
 * Figma "Networks" (side menu → Networks): search, the networks with a tick for "show in my lists",
 * the active one filled indigo. The selected network is listed first.
 *
 * Only Ethereum and Sepolia are listed. Sepolia is active and Ethereum mainnet can't be switched to
 * yet (PAWS runs on Sepolia only), so it starts unticked. Ticks are UI-only local state; nothing reaches the backend.
 */
import { useState } from "react";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { ACTIVE_NETWORK_ID, networkOptions, type NetworkOption } from "../mockData";
import styles from "./NetworksPanel.module.css";

const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

export function NetworksPanel({ onBack }: { onBack: () => void }) {
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState<Record<string, boolean>>(PHONE ? { ethereum: true, sepolia: true } : { ethereum: false, sepolia: true });
  const q = query.trim().toLowerCase();
  const matches = (n: NetworkOption) => !q || n.name.toLowerCase().includes(q) || String(n.numericId).includes(q);
  // The selected network goes on top, the rest keep their order.
  const listed = [...networkOptions].sort((x, y) => Number(y.id === ACTIVE_NETWORK_ID) - Number(x.id === ACTIVE_NETWORK_ID)).filter(matches);

  const row = (n: NetworkOption) => {
    const active = n.id === ACTIVE_NETWORK_ID;
    return (
      <li key={n.id}>
        <div className={active ? `${styles.row} ${styles.active}` : styles.row} aria-current={active ? "true" : undefined}>
          <input
            type="checkbox"
            className={styles.check}
            checked={shown[n.id] ?? false}
            disabled={active} // the active network is always shown
            onChange={(e) => setShown((s) => ({ ...s, [n.id]: e.target.checked }))}
            aria-label={`Show ${n.name} in my lists`}
          />
          <img className={styles.logo} src={n.logo} alt="" draggable={false} data-testnet={n.testnet} />
          <span className={styles.nameBlock}>
            <span className={styles.name}>{n.name}</span>
            <span className={styles.sub}>
              {n.testnet ? "Test network" : "Mainnet"} · chain {n.numericId}
            </span>
          </span>
          {active ? <span className={styles.pill}>Active</span> : !n.available && <span className={styles.soon}>Coming soon</span>}
        </div>
      </li>
    );
  };

  return (
    <Panel variant="menu" className={styles.panel} aria-labelledby="networks-title">
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={onBack} aria-label="Back to home">
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 id="networks-title" className={styles.title}>
          Networks
        </h1>
      </div>

      <label className={styles.search}>
        <Icon name="search" size={18} />
        <input type="search" placeholder="Search networks" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search networks" />
      </label>

      <ul className={styles.list} aria-label="Networks">
        {listed.map(row)}
      </ul>

      {listed.length === 0 && <p className={styles.empty}>No networks match "{query}".</p>}

      <p className={styles.note}>PAWS runs on the Sepolia test network for now. Ethereum mainnet will be available later.</p>
    </Panel>
  );
}
