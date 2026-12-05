import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { shortenAddress } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { CopiedTag } from "@/components/CopiedTag";
import { Panel } from "@/components/Panel";
import { useDismiss } from "@/hooks/useDismiss";
import { copyText } from "@/lib/clipboard";
import type { MockAccount, MockWallet } from "../mockData";
import dialogStyles from "./NameDialog.module.css";
import styles from "./AccountsWallets.module.css";

const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

interface AccountsWalletsProps {
  wallets: MockWallet[];
  selectedAddress: string;
  onBack: () => void;
  onSelect: (address: string) => void;
  onRenameWallet: (walletName: string) => void;
  onRenameAccount: (account: MockAccount) => void;
  /** Why an account can't be renamed (shown greyed out in its ⋮ menu), or undefined if it can. */
  renameBlockedReason?: (account: MockAccount) => string | undefined;
  onAddAccount: (walletName: string) => void;
  /** A wallet whose accounts aren't shown yet: ask for its PIN. */
  onOpenWallet: (walletName: string) => void;
  onAddWallet: () => void;
  onRemoveWallet?: (walletName: string) => void;
  onRemoveAccount?: (account: MockAccount) => void;
  removeBlockedReason?: (account: MockAccount) => string | undefined;
  /** No longer shown (spec 3.1 removed "Connect hardware wallet"); kept so existing callers still compile. */
  onConnectHardware?: () => void;
}

/**
 * Figma "Accounts & Wallets" (from the ☰ menu): every wallet with its accounts and balances, the
 * selected account filled in indigo. Rename, add account, add wallet.
 * Balances are placeholders until the backend is wired in. Every wallet on this computer is listed;
 * one whose accounts aren't known yet shows "Enter PIN to open this wallet" instead.
 */
export function AccountsWallets(props: AccountsWalletsProps) {
  const {
    wallets,
    selectedAddress,
    onBack,
    onSelect,
    onRenameWallet,
    onRenameAccount,
    renameBlockedReason,
    onAddAccount,
    onOpenWallet,
    onAddWallet,
    onRemoveWallet,
    onRemoveAccount,
    removeBlockedReason,
  } = props;
  let position = 0; // badges count 1, 2, 3… across all wallets, as in the header dropdown

  return (
    <Panel
      variant="menu"
      className={styles.column}
      aria-labelledby="accounts-title"
    >
      <header className={styles.top}>
        <button
          type="button"
          className={styles.back}
          onClick={onBack}
          aria-label="Back to wallet"
        >
          <Icon name="back" size={26} />
        </button>
        <h1 id="accounts-title" className={styles.title}>
          Accounts &amp; Wallets
        </h1>
      </header>

      <div className={styles.scroll}>
        {wallets.map((w) => {
          const rename = (
            <>
              <button
                type="button"
                className={`${styles.iconButton} ${styles.renameIcon}`}
                onClick={() => onRenameWallet(w.name)}
                aria-label={`Rename ${w.name}`}
                title="Rename wallet"
              >
                <Icon name="pencil" size={16} />
              </button>
              {onRemoveWallet && (
                <button
                  type="button"
                  className={`${styles.iconButton} ${styles.renameIcon}`}
                  onClick={() => onRemoveWallet(w.name)}
                  aria-label={`Remove ${w.name}`}
                  title="Remove wallet"
                >
                  <Icon name="close" size={16} />
                </button>
              )}
            </>
          );
          const body = w.accountsHidden ? (
              <button
                type="button"
                className={styles.openRow}
                onClick={() => onOpenWallet(w.name)}
              >
                <span className={styles.badge} aria-hidden>
                  <Icon name="lock" size={16} />
                </span>
                <span className={styles.openText}>
                  Enter PIN to open this wallet
                </span>
                <Icon name="chevronRight" size={20} />
              </button>
            ) : (
              <>
                <ul
                  className={styles.accounts}
                  role="radiogroup"
                  aria-label={`${w.name} accounts`}
                >
                  {w.accounts.map((a) => {
                    position += 1;
                    return (
                      <li key={a.address}>
                        <AccountRow
                          position={position}
                          account={a}
                          selected={a.address === selectedAddress}
                          onSelect={onSelect}
                          onRename={onRenameAccount}
                          renameBlocked={a.isAgent ? "The Agent Account has a fixed name." : renameBlockedReason?.(a)}
                          onRemove={onRemoveAccount}
                          removeBlocked={
                            a.isAgent
                              ? "The Agent Account cannot be removed."
                              : a.index === 0
                                ? "A wallet's main account cannot be removed."
                                : removeBlockedReason?.(a)
                          }
                        />
                      </li>
                    );
                  })}
                </ul>

                {w.kind === "mnemonic" ? (
                  <button
                    type="button"
                    className={`${styles.accent} ${styles.addAccount}`}
                    onClick={() => onAddAccount(w.name)}
                  >
                    <Icon name="plus" size={16} /> Add account
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`${styles.accent} ${styles.addAccount}`}
                      disabled
                      aria-describedby={`pk-note-${position}`}
                    >
                      <Icon name="plus" size={16} /> Add account
                    </button>
                    <p id={`pk-note-${position}`} className={styles.note}>
                      Imported with a private key, so you can't add accounts
                      here.
                    </p>
                  </>
                )}
              </>
            );
          // Phone: each wallet is a group that folds away; the one holding the selected account starts open.
          return PHONE ? (
            <details
              key={w.name}
              className={styles.wallet}
              open={wallets.length === 1 || w.accounts.some((a) => a.address === selectedAddress)}
            >
              <summary className={styles.walletHead}>
                <h2 className={styles.walletName}>{w.name}</h2>
                <span className={styles.count}>
                  {w.accountsHidden ? "Locked" : `${w.accounts.length} account${w.accounts.length === 1 ? "" : "s"}`}
                </span>
                <Icon name="chevronDown" size={20} className={styles.fold} />
              </summary>
              {body}
              <div className={styles.walletActions}>
                <button type="button" className={styles.walletAction} onClick={() => onRenameWallet(w.name)}>
                  <Icon name="pencil" size={16} /> Rename wallet
                </button>
                {onRemoveWallet && (
                  <button type="button" className={`${styles.walletAction} ${styles.walletRemove}`} onClick={() => onRemoveWallet(w.name)}>
                    <Icon name="close" size={16} /> Remove
                  </button>
                )}
              </div>
            </details>
          ) : (
            <section key={w.name} className={styles.wallet} aria-label={w.name}>
              <div className={styles.walletHead}>
                <h2 className={styles.walletName}>{w.name}</h2>
                {rename}
              </div>
              {body}
            </section>
          );
        })}

        <div className={styles.footer}>
          <button type="button" className={styles.accent} onClick={onAddWallet}>
            <Icon name="plus" size={16} /> Add wallet
          </button>
        </div>
      </div>
    </Panel>
  );
}

interface AccountRowProps {
  position: number;
  account: MockAccount;
  selected: boolean;
  onSelect: (address: string) => void;
  onRename: (account: MockAccount) => void;
  renameBlocked?: string;
  onRemove?: (account: MockAccount) => void;
  removeBlocked?: string;
}

/** One account card: badge, name, short address + copy, balance, ⋮ menu. Click, Enter or Space selects it. */
function AccountRow({
  position,
  account,
  selected,
  onSelect,
  onRename,
  renameBlocked,
  onRemove,
  removeBlocked,
}: AccountRowProps) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  async function copy() {
    if (await copyText(account.address)) setCopied(true);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.target !== e.currentTarget) return; // keys on the inner buttons are theirs
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect(account.address);
    }
  }

  return (
    <div
      role="radio"
      aria-checked={selected}
      tabIndex={0}
      className={
        selected ? `${styles.account} ${styles.selected}` : styles.account
      }
      onClick={() => onSelect(account.address)}
      onKeyDown={onKeyDown}
    >
      <span className={styles.badge} aria-hidden>
        {position}
      </span>
      <span className={styles.accountText}>
        <span className={styles.accountName}>{account.name}</span>
        <span className={styles.addressLine}>
          <span className={styles.address} title={account.address}>
            {shortenAddress(account.address)}
          </span>
          <button
            type="button"
            className={styles.iconButton}
            onClick={(e) => {
              e.stopPropagation();
              void copy();
            }}
            aria-label={
              copied ? "Address copied" : `Copy address of ${account.name}`
            }
            title={copied ? "Copied" : "Copy address"}
          >
            <Icon name="copy" size={15} strokeWidth={1.8} />
          </button>
          {copied && <CopiedTag className={styles.copied} />}
        </span>
      </span>
      {/* Real accounts: the ETH balance (no prices yet). Mock accounts: their demo USD value. */}
      <span className={styles.balance}>
        {account.balanceLabel ?? (account.balanceUsd !== undefined ? usd.format(account.balanceUsd) : "")}
      </span>
      <RowMenu
        account={account}
        onRename={onRename}
        onCopy={copy}
        renameBlocked={renameBlocked}
        onRemove={onRemove}
        removeBlocked={removeBlocked}
      />
    </div>
  );
}

/** The ⋮ menu on an account card. */
function RowMenu({
  account,
  onRename,
  onCopy,
  renameBlocked,
  onRemove,
  removeBlocked,
}: {
  account: MockAccount;
  onRename: (a: MockAccount) => void;
  onCopy: () => void;
  renameBlocked?: string;
  onRemove?: (a: MockAccount) => void;
  removeBlocked?: string;
}) {
  const [open, setOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(
    ref,
    open,
    useCallback(() => setOpen(false), []),
  );

  const choose = (fn: () => void) => (e: MouseEvent) => {
    e.stopPropagation();
    setOpen(false);
    fn();
  };

  return (
    // Clicks and keys inside the menu must not select the row underneath.
    <div
      className={styles.more}
      ref={ref}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className={styles.iconButton}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`More options for ${account.name}`}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="moreVertical" size={20} />
      </button>
      {open && (
        <div role="menu" className={styles.menu}>
          <button
            type="button"
            role="menuitem"
            disabled={Boolean(renameBlocked)}
            title={renameBlocked}
            onClick={choose(() => onRename(account))}
          >
            <Icon name="pencil" size={16} /> Rename
          </button>
          <button type="button" role="menuitem" onClick={choose(onCopy)}>
            <Icon name="copy" size={16} /> Copy address
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.danger}
            disabled={Boolean(removeBlocked)}
            title={removeBlocked}
            onClick={choose(() => (onRemove ? onRemove(account) : setConfirmRemove(true)))}
          >
            <Icon name="close" size={16} /> Remove
          </button>
        </div>
      )}
      <Modal
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title={`Remove ${account.name}?`}
        description="It will no longer be listed in this wallet."
      >
        <div className={dialogStyles.actions}>
          <button type="button" className={dialogStyles.confirm} onClick={() => setConfirmRemove(false)}>
            Remove
          </button>
          <button type="button" className={dialogStyles.cancel} onClick={() => setConfirmRemove(false)}>
            Cancel
          </button>
        </div>
      </Modal>
    </div>
  );
}
