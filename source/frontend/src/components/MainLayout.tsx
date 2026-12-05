/**
 * Frame shared by the main app screens (Home, Accounts & Wallets, Connected apps…): the side menu
 * that pushes the page over, the top bar with the wallet / account switcher and PAWS logo, and the
 * page's columns.
 *
 * It also owns wallet switching, so it works the same on every screen: accounts in a wallet already
 * opened this session switch straight away, others ask for that wallet's PIN first
 * (SwitchWalletDialog); adding and renaming accounts / wallets use NameDialog. Pages reach these
 * through useAccountActions().
 *
 * Real wallets: adding and renaming accounts go to the backend (wallet.addAccount / renameAccount).
 * When the wallet's 10-minute session has run out, the PIN dialog asks for it and the action is
 * retried. Renaming a wallet stays in memory (the backend has no wallet rename). Mock wallets
 * (browser preview): everything stays in walletUiStore.
 */
import { createContext, useContext, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { sideMenu } from "@/app/navigation";
import { onboardingPaths } from "@/features/onboarding";
import { enter, motion } from "@/components/motion";
import { LockOverlay, useInactivityLock } from "@/features/animations";
import { GiftClaimHost } from "@/features/gift";
import { Tutorial } from "@/features/tutorial";
import { AccountSwitcher, NameDialog, SwitchWalletDialog, useCurrentAccount, useWalletList, walletApi } from "@/features/wallet";
import dialogStyles from "@/features/wallet/components/NameDialog.module.css";
import { Modal } from "@/components/Modal";
import type { SwitchTarget } from "@/features/wallet/components/SwitchWalletDialog";
import { useLayoutStore } from "@/store/layoutStore";
import { useWalletUiStore, walletOf } from "@/store/walletUiStore";
import { AppHeader } from "./AppHeader";
import { SideMenu, type SideMenuSection } from "./SideMenu";
import { useSplit } from "./useSplit";
import styles from "./MainLayout.module.css";

const notWired = (what: string) => console.info(`[ui-only] ${what} is not connected yet`);

/** Which name dialog is open: add an account to a wallet, rename a wallet, or rename an account. */
export type NameEdit =
  | { kind: "addAccount"; wallet: string }
  | { kind: "renameWallet"; wallet: string }
  | { kind: "renameAccount"; address: string; name: string };

interface AccountActions {
  /** Select an account; asks for its wallet's PIN first when that wallet isn't opened yet. */
  requestAccount: (address: string) => void;
  /** "Enter PIN to open this wallet" on a wallet whose accounts aren't shown yet. */
  requestWallet: (walletName: string) => void;
  editName: (edit: NameEdit) => void;
  requestRemoveWallet: (walletName: string) => void;
  requestRemoveAccount: (address: string) => void;
  /**
   * Ask for a wallet's PIN because its backend session ran out, then run `then` (e.g. retry a send).
   * Doesn't change the selected account.
   */
  requestUnlock: (walletId: string, then: () => void) => void;
}

const AccountActionsContext = createContext<AccountActions | null>(null);

/** Wallet switching and the name dialogs, for screens inside MainLayout (e.g. Accounts & Wallets). */
export function useAccountActions(): AccountActions {
  const actions = useContext(AccountActionsContext);
  if (!actions) throw new Error("useAccountActions must be used inside MainLayout");
  return actions;
}

interface MainLayoutProps {
  /** The page's columns, placed in the <main> grid. */
  children: ReactNode;
  /** Grid columns for <main>; `[data-menu-open="true"]` on the page root marks the menu as open. */
  mainClassName?: string;
  /** Rendered outside <main>, e.g. dialogs. */
  overlays?: ReactNode;
  /** The phone's menu pages: only the wallet actions and their dialogs (no header, side menu or page frame). */
  bare?: boolean;
  /** Mittens' share of the columns (percent) until the user drags the divider. */
  mittensPct?: number;
}

export function MainLayout({ children, mainClassName, overlays, bare = false, mittensPct = 40 }: MainLayoutProps) {
  const mainRef = useRef<HTMLElement>(null);
  const split = useSplit(mittensPct, mainRef);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const menuOpen = useLayoutStore((s) => s.menuOpen);
  const setMenuOpen = useLayoutStore((s) => s.setMenuOpen);
  const selectAccount = useWalletUiStore((s) => s.selectAccount);
  const renameWallet = useWalletUiStore((s) => s.renameWallet);
  const renameAccount = useWalletUiStore((s) => s.renameAccount);
  const addAccount = useWalletUiStore((s) => s.addAccount);
  const removeWallet = useWalletUiStore((s) => s.removeWallet);
  const removeAccount = useWalletUiStore((s) => s.removeAccount);
  const openWallet = useWalletUiStore((s) => s.openWallet);
  const { isMock, wallets, allAccounts, account, currentWallet } = useCurrentAccount();
  const [nameEdit, setNameEdit] = useState<NameEdit | null>(null);
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<SwitchTarget | null>(null);
  const [removeTarget, setRemoveTarget] = useState<
    | { kind: "wallet"; walletId: string; walletName: string }
    | { kind: "account"; walletId: string; index: number; accountName: string; address: string }
    | null
  >(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  // Real wallets lock themselves after 10 idle minutes; Mittens says bye until the user wakes the lock screen.
  const idle = useInactivityLock(!isMock && !bare);

  // Every wallet on this computer is listed; in the browser preview the prototype's mock data shows.
  useWalletList(() => navigate(onboardingPaths.unlock, { replace: true }));

  const actions: AccountActions = {
    requestAccount(address) {
      const target = walletOf(wallets, address);
      if (!target || target === currentWallet || target.opened) return selectAccount(address);
      setSwitchTarget({ walletId: target.id ?? target.name, walletName: target.name, address });
    },
    requestWallet(walletName) {
      const target = wallets.find((w) => w.name === walletName);
      if (target) setSwitchTarget({ walletId: target.id ?? target.name, walletName: target.name });
    },
    editName: (edit) => {
      setNameError(null);
      setNameEdit(edit);
    },
    requestRemoveWallet: (walletName) => {
      const target = wallets.find((w) => w.name === walletName);
      if (!target) return;
      setRemoveError(null);
      setRemoveTarget({ kind: "wallet", walletId: target.id ?? target.name, walletName: target.name });
    },
    requestRemoveAccount: (address) => {
      const w = walletOf(wallets, address);
      const acct = w?.accounts.find((a) => a.address === address);
      if (!w || !acct || acct.isAgent || acct.index <= 0) return;
      setRemoveError(null);
      setRemoveTarget({
        kind: "account",
        walletId: w.id ?? w.name,
        index: acct.index,
        accountName: acct.name,
        address: acct.address,
      });
    },
    requestUnlock(walletId, then) {
      const target = wallets.find((w) => (w.id ?? w.name) === walletId);
      setSwitchTarget({ walletId, walletName: target?.name ?? walletId, reason: "unlock", onUnlocked: then });
    },
  };

  const menuSections: SideMenuSection[] = useMemo(
    () =>
      sideMenu.map((section) => ({
        title: section.title,
        items: section.items.map((item) => ({
          label: item.label,
          onSelect: () => {
            if (!item.path) return notWired(`menu: ${item.label}`);
            setMenuOpen(false); // the menu closes when you open a screen (Figma)
            navigate(item.path);
          },
        })),
      })),
    [navigate, setMenuOpen],
  );

  // Dialog text, and the names the new name must not clash with.
  const dialog = (() => {
    if (!nameEdit) return null;
    if (nameEdit.kind === "addAccount") {
      const w = wallets.find((x) => x.name === nameEdit.wallet);
      const used = allAccounts.map((a) => a.name);
      let n = allAccounts.length + 1;
      while (used.includes(`Account ${n}`)) n += 1;
      return { title: `Add an account to ${nameEdit.wallet}`, label: "Account name", initial: `Account ${n}`, confirm: "Add account", taken: w?.accounts.map((a) => a.name) ?? [] };
    }
    if (nameEdit.kind === "renameWallet") {
      return { title: "Rename wallet", label: "Wallet name", initial: nameEdit.wallet, confirm: "Save", taken: wallets.map((w) => w.name) };
    }
    const w = wallets.find((x) => x.accounts.some((a) => a.address === nameEdit.address));
    return { title: "Rename account", label: "Account name", initial: nameEdit.name, confirm: "Save", taken: w?.accounts.map((a) => a.name) ?? [] };
  })();

  /** Real wallets: add / rename an account in the backend, then show what it returns. */
  async function saveInBackend(edit: Exclude<NameEdit, { kind: "renameWallet" }>, name: string): Promise<void> {
    const wallet = edit.kind === "addAccount" ? wallets.find((w) => w.name === edit.wallet) : walletOf(wallets, edit.address);
    if (!wallet) throw new Error("That wallet isn't listed any more.");
    const walletId = wallet.id ?? wallet.name;
    if (edit.kind === "addAccount") {
      const before = new Set(wallet.accounts.map((a) => a.address.toLowerCase()));
      const view = await walletApi.addAccount(walletId, name);
      const added = view.accounts.find((a) => !before.has(a.address.toLowerCase()));
      openWallet({ name: view.name, kind: view.kind, accounts: view.accounts, agent: view.agent }, added?.address);
    } else {
      const index = wallet.accounts.find((a) => a.address === edit.address)?.index;
      if (index === undefined || index < 0) throw new Error("Select a regular account to rename.");
      const view = await walletApi.renameAccount(walletId, index, name);
      openWallet({ name: view.name, kind: view.kind, accounts: view.accounts, agent: view.agent }, useWalletUiStore.getState().selectedAddress ?? undefined);
    }
  }

  async function saveName(name: string) {
    if (!nameEdit) return;
    if (isMock || nameEdit.kind === "renameWallet") {
      // Mock wallets, and wallet names (no backend rename yet): in memory only.
      if (nameEdit.kind === "addAccount") addAccount(nameEdit.wallet, name);
      else if (nameEdit.kind === "renameWallet") renameWallet(nameEdit.wallet, name);
      else renameAccount(nameEdit.address, name);
      setNameEdit(null);
      return;
    }
    const edit = nameEdit;
    setNameBusy(true);
    setNameError(null);
    try {
      await saveInBackend(edit, name);
      setNameEdit(null);
    } catch (e) {
      if (walletApi.isLockedError(e)) {
        // Session ran out: ask for the PIN, then try again with the same name.
        const w = edit.kind === "addAccount" ? wallets.find((x) => x.name === edit.wallet) : walletOf(wallets, edit.address);
        const walletId = w?.id ?? w?.name ?? "";
        setNameEdit(null);
        actions.requestUnlock(walletId, () => {
          setNameEdit(edit);
          setNameBusy(true);
          saveInBackend(edit, name)
            .then(() => setNameEdit(null))
            .catch((err: unknown) => setNameError(walletApi.errorMessage(err)))
            .finally(() => setNameBusy(false));
        });
      } else setNameError(walletApi.errorMessage(e));
    } finally {
      setNameBusy(false);
    }
  }

  async function confirmRemove() {
    if (!removeTarget || removeBusy) return;
    const target = removeTarget;
    if (isMock) {
      if (target.kind === "wallet") removeWallet(target.walletId);
      else removeAccount(target.address);
      setRemoveTarget(null);
      if (target.kind === "wallet" && useWalletUiStore.getState().wallets.length === 0) {
        navigate(onboardingPaths.add, { replace: true });
      }
      return;
    }
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      if (target.kind === "wallet") {
        await walletApi.deleteWallet(target.walletId);
        removeWallet(target.walletId);
        setRemoveTarget(null);
        if (useWalletUiStore.getState().wallets.length === 0) {
          navigate(onboardingPaths.add, { replace: true });
        }
      } else {
        await walletApi.removeAccount(target.walletId, target.index);
        removeAccount(target.address);
        setRemoveTarget(null);
      }
    } catch (e) {
      if (target.kind === "account" && walletApi.isLockedError(e)) {
        setRemoveTarget(null);
        actions.requestUnlock(target.walletId, () => {
          setRemoveTarget(target);
          setRemoveBusy(true);
          walletApi
            .removeAccount(target.walletId, target.index)
            .then(() => {
              removeAccount(target.address);
              setRemoveTarget(null);
            })
            .catch((err: unknown) => setRemoveError(walletApi.errorMessage(err)))
            .finally(() => setRemoveBusy(false));
        });
      } else {
        setRemoveError(walletApi.errorMessage(e));
      }
    } finally {
      setRemoveBusy(false);
    }
  }

  const dialogs = (
    <>
      <SwitchWalletDialog target={switchTarget} onClose={() => setSwitchTarget(null)} />
      <GiftClaimHost />
      {idle.locked && <LockOverlay onWake={idle.wake} />}
      <NameDialog
        open={dialog !== null}
        title={dialog?.title ?? ""}
        label={dialog?.label ?? ""}
        initial={dialog?.initial ?? ""}
        confirmLabel={dialog?.confirm ?? ""}
        taken={dialog?.taken}
        onCancel={() => setNameEdit(null)}
        onConfirm={(name) => void saveName(name)}
        busy={nameBusy}
        serverError={nameError}
      />
      <Modal
        open={removeTarget !== null}
        onClose={() => !removeBusy && setRemoveTarget(null)}
        title={removeTarget?.kind === "wallet" ? `Remove ${removeTarget.walletName}?` : `Remove ${removeTarget?.accountName ?? "account"}?`}
        description={
          removeTarget?.kind === "wallet"
            ? "This deletes the wallet from this device. Make sure you have your recovery phrase or private key backed up."
            : "This account will no longer be listed in this wallet."
        }
      >
        {removeError && <p className={dialogStyles.error}>{removeError}</p>}
        <div className={dialogStyles.actions}>
          <button type="button" className={dialogStyles.confirm} disabled={removeBusy} onClick={() => void confirmRemove()}>
            {removeBusy ? "Removing…" : "Remove"}
          </button>
          <button type="button" className={dialogStyles.cancel} disabled={removeBusy} onClick={() => setRemoveTarget(null)}>
            Cancel
          </button>
        </div>
      </Modal>
    </>
  );

  if (bare) {
    return (
      <AccountActionsContext.Provider value={actions}>
        {children}
        {dialogs}
      </AccountActionsContext.Provider>
    );
  }

  return (
    <AccountActionsContext.Provider value={actions}>
      <div className={styles.page} data-menu-open={menuOpen}>
        {menuOpen && <SideMenu sections={menuSections} onClose={() => setMenuOpen(false)} />}
        <motion.div className={styles.content} {...enter()}>
          <AppHeader menuOpen={menuOpen} onOpenMenu={() => setMenuOpen(true)}>
            {account && (
              <AccountSwitcher
                wallets={wallets}
                selected={account}
                onSelect={actions.requestAccount}
                onOpenWallet={actions.requestWallet}
                onAddAccount={(walletName) => setNameEdit({ kind: "addAccount", wallet: walletName })}
                onAddWallet={() => navigate(onboardingPaths.add, { state: { from: pathname } })}
                onRemoveWallet={actions.requestRemoveWallet}
                onRemoveAccount={actions.requestRemoveAccount}
              />
            )}
          </AppHeader>
          <main
            ref={mainRef}
            className={[styles.main, mainClassName].filter(Boolean).join(" ")}
            style={{ gridTemplateColumns: `minmax(0, ${100 - split.pct}fr) minmax(0, ${split.pct}fr)`, "--mittens-pct": split.pct } as CSSProperties}
          >
            {children}
            <div className={styles.splitHandle} {...split.handle} />
          </main>
        </motion.div>
        {dialogs}
        {overlays}
        <Tutorial />
      </div>
    </AccountActionsContext.Provider>
  );
}
