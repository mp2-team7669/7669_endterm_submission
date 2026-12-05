/**
 * Figma "Receive": a plain EIP-681 link to this address on Sepolia (`ethereum:<address>@11155111`) with copy and its
 * QR code, then the same address on every network, each with copy and a full-address view.
 * Real wallets (`real`): only Sepolia is listed, the one network PAWS runs on, so nobody is told to
 * send real mainnet funds the app can't show yet.
 */
import { useState } from "react";
import { shortenAddress } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import { QrCode } from "@/components/QrCode";
import { networks } from "@/lib/images";
import { square } from "@/lib/scale";
import { CopyButton, FlowHeader, SearchField } from "./shared";
import { RequestPaymentPanel } from "./RequestPaymentPanel";
import styles from "./actions.module.css";

export function ReceiveScreen({ address, walletId, real = false, onClose }: { address: string; walletId?: string; real?: boolean; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [qrOpen, setQrOpen] = useState(false);
  const available = real ? [{ id: "sepolia", name: "Sepolia (test network)", logo: networks.find((n) => n.id === "ethereum")!.logo }] : networks;
  const shown = available.filter((n) => n.name.toLowerCase().includes(query.trim().toLowerCase()));
  // No amount and no PIN: just the address on Sepolia (chain id 11155111). Signed payment requests are below.
  const link = `ethereum:${address}@11155111`;

  return (
    <>
      <FlowHeader title="Receive" onBack={onClose} />
      <p className={styles.notice}>
        {real ? "PAWS runs on the Sepolia test network for now. Only send Sepolia test ETH and tokens to this address." : "Your address is the same on all these networks. Make sure the sender uses the right one."}
      </p>
      <SearchField value={query} onChange={setQuery} placeholder="Search networks" label="Search networks" />
      <div className={styles.body}>
        <section className={styles.receiveDropdown} aria-label="Link to this address">
          <button
            type="button"
            className={styles.receiveToggle}
            aria-expanded={qrOpen}
            onClick={() => setQrOpen((open) => !open)}
          >
            <span className={styles.receiveToggleLabel}>Address QR code</span>
            <span className={styles.mono}>{shortenAddress(address)}</span>
            <Icon name="chevronDown" size={16} />
          </button>
          {qrOpen && (
            <div className={styles.receiveLink}>
              <QrCode text={link} label="QR code of the link to this address" />
              <div className={styles.receiveLinkRow}>
                <span className={styles.mono}>{link}</span>
                <CopyButton text={link} label="Copy link" />
              </div>
            </div>
          )}
        </section>
        {shown.length === 0 ? (
          <p className={styles.empty}>No networks match “{query}”.</p>
        ) : (
          <ul className={styles.list}>
            {shown.map((n) => (
              <li key={n.id} className={styles.networkRow}>
                <img src={n.logo} alt="" style={square(28)} draggable={false} />
                <span className={styles.networkName}>{n.name}</span>
                <span className={styles.mono}>{shortenAddress(address)}</span>
                <CopyButton text={address} label={`Copy ${n.name} address`} />
              </li>
            ))}
          </ul>
        )}
        {real && walletId && <RequestPaymentPanel walletId={walletId} address={address} />}
      </div>
    </>
  );
}
