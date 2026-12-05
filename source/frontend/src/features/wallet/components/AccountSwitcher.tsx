import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AddressChip, shortenAddress } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import { useDismiss } from "@/hooks/useDismiss";
import { copyText } from "@/lib/clipboard";
import { CopiedTag } from "@/components/CopiedTag";
import { square } from "@/lib/scale";
import { icons } from "@/lib/images";
import type { MockAccount, MockWallet } from "../mockData";
import styles from "./AccountSwitcher.module.css";

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

interface AccountSwitcherProps {
  wallets: MockWallet[];
  selected: MockAccount;
  onSelect: (address: string) => void;
  onAddAccount: (walletName: string) => void;
  /** A wallet whose accounts aren't shown yet: ask for its PIN. */
  onOpenWallet: (walletName: string) => void;
  onAddWallet: () => void;
  onRemoveWallet?: (walletName: string) => void;
  onRemoveAccount?: (address: string) => void;
}

/**
 * Header breadcrumb "Wallet > Account ⌄ 0x71C…9A4E ⧉". Wallet name and account name both open
 * the account dropdown: accounts grouped by wallet, with balances, copy buttons, "Add account"
 * (not for private-key wallets) and "Add wallet".
 */
export function AccountSwitcher({
  wallets,
  selected,
  onSelect,
  onAddAccount,
  onOpenWallet,
  onAddWallet,
  onRemoveWallet,
  onRemoveAccount,
}: AccountSwitcherProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  useDismiss(
    rootRef,
    open,
    useCallback(() => setOpen(false), []),
  );

  // The list scrolls once it's long: open it with the selected account in view.
  useEffect(() => {
    if (open)
      rootRef.current
        ?.querySelector('[role="menuitemradio"][aria-checked="true"]')
        ?.scrollIntoView({ block: "nearest" });
  }, [open]);

  const wallet = wallets.find((w) =>
    w.accounts.some((a) => a.address === selected.address),
  );
  let position = 0; // account badges count 1, 2, 3… across all wallets

  const triggerProps = {
    type: "button" as const,
    "aria-haspopup": "menu" as const,
    "aria-expanded": open,
    "aria-controls": menuId,
    onClick: () => setOpen((o) => !o),
  };

  return (
    <div className={styles.crumbs} ref={rootRef}>
      <button {...triggerProps} className={styles.walletName}>
        {wallet?.name ?? "Wallet"}
      </button>
      <img
        src={icons.chevronRight}
        alt=""
        width={22}
        height={22}
        style={square(22)}
        className={styles.separator}
        draggable={false}
      />
      <button {...triggerProps} className={styles.accountName}>
        {selected.name}
        <img
          src={icons.caretDown}
          alt=""
          width={22}
          height={22}
          style={square(22)}
          draggable={false}
        />
      </button>
      <AddressChip address={selected.address} />

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="Accounts and wallets"
          className={styles.menu}
        >
          {wallets.map((w) => (
            <section key={w.name} className={styles.group} aria-label={w.name}>
              <div className={styles.groupHead}>
                <h3 className={styles.groupTitle}>{w.name}</h3>
                {onRemoveWallet && (
                  <button
                    type="button"
                    className={styles.removeBtn}
                    aria-label={`Remove ${w.name}`}
                    title="Remove wallet"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpen(false);
                      onRemoveWallet(w.name);
                    }}
                  >
                    <Icon name="close" size={14} strokeWidth={2.2} />
                  </button>
                )}
              </div>
              {w.accountsHidden ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.openRow}
                  onClick={() => {
                    setOpen(false);
                    onOpenWallet(w.name);
                  }}
                >
                  <span className={styles.badge} aria-hidden>
                    <Icon name="lock" size={14} />
                  </span>
                  <span className={styles.accountLabel}>
                    Enter PIN to open this wallet
                  </span>
                </button>
              ) : (
                <>
                  <ul className={styles.accounts}>
                    {w.accounts.map((a) => {
                      position += 1;
                      const isSelected = a.address === selected.address;
                      return (
                        <li key={a.address} role="none">
                          <div
                            role="menuitemradio"
                            aria-checked={isSelected}
                            tabIndex={0}
                            className={
                              isSelected
                                ? `${styles.account} ${styles.selected}`
                                : styles.account
                            }
                            onClick={() => {
                              onSelect(a.address);
                              setOpen(false);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onSelect(a.address);
                                setOpen(false);
                              }
                            }}
                          >
                            <span className={styles.badge}>{position}</span>
                            <span className={styles.accountText}>
                              <span className={styles.accountLabel}>
                                {a.name}
                              </span>
                              <span className={styles.addressRow}>
                                <span className={styles.address}>
                                  {shortenAddress(a.address)}
                                </span>
                                <CopyIcon address={a.address} />
                              </span>
                            </span>
                            {(a.balanceLabel ?? a.balanceUsd) !== undefined && (
                              <span className={styles.balance}>
                                {a.balanceLabel ?? usd.format(a.balanceUsd ?? 0)}
                              </span>
                            )}
                            {onRemoveAccount && !a.isAgent && a.index > 0 && (
                              <button
                                type="button"
                                className={styles.removeBtn}
                                aria-label={`Remove ${a.name}`}
                                title="Remove account"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setOpen(false);
                                  onRemoveAccount(a.address);
                                }}
                                onKeyDown={(e) => e.stopPropagation()}
                              >
                                <Icon name="close" size={14} strokeWidth={2.2} />
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  {w.kind === "privateKey" ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.add}
                        disabled
                      >
                        <Icon name="plus" size={14} strokeWidth={2.2} /> Add
                        account
                      </button>
                      <p className={styles.note}>
                        Imported with a private key, so you can't add accounts
                        here.
                      </p>
                    </>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.add}
                      onClick={() => {
                        setOpen(false);
                        onAddAccount(w.name);
                      }}
                    >
                      <Icon name="plus" size={14} strokeWidth={2.2} /> Add
                      account
                    </button>
                  )}
                </>
              )}
            </section>
          ))}
          <div className={styles.addWallet}>
            <button
              type="button"
              role="menuitem"
              className={styles.add}
              onClick={() => {
                setOpen(false);
                onAddWallet();
              }}
            >
              <Icon name="plus" size={14} strokeWidth={2.2} /> Add wallet
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Small copy button inside an account row; doesn't select the row. */
function CopyIcon({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <button
      type="button"
      className={styles.copy}
      aria-label={copied ? "Copied" : `Copy address ${address}`}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(address).then((ok) => ok && setCopied(true));
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {copied ? (
        <CopiedTag />
      ) : (
        <img src={icons.copy} alt="" width={14} height={14} style={square(14)} draggable={false} />
      )}
    </button>
  );
}
