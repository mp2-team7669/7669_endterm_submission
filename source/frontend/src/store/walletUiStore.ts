import { create } from "zustand";
import { mockWallets, type MockWallet } from "@/features/wallet/mockData";

export type AssetTab = "tokens" | "nfts";

/** Public wallet info shown on the home screen. Names and addresses only: never PINs, phrases or keys. */
export interface ActiveWallet {
  name: string;
  kind: "mnemonic" | "privateKey";
  accounts: { index: number; name: string; address: string }[];
  agent?: string | null;
}

interface WalletUiState {
  /** True once real wallets came from the backend; false → the prototype's mock wallets (browser preview). */
  isReal: boolean;
  /** Address of the selected account; null = the first account. */
  selectedAddress: string | null;
  /**
   * Every wallet on this computer, listed in the header dropdown and on "Accounts & Wallets".
   * A wallet's accounts are only known after its PIN has been entered (`accountsHidden` until then).
   * Each real wallet keeps its backend name in `id`, so a rename made here survives a refresh.
   * UI-only: renames and new accounts change this list in memory; nothing is sent to the backend.
   */
  wallets: MockWallet[];
  assetTab: AssetTab;
  showNetworks: boolean;
  /**
   * The full list of wallets on this computer (`names`, in backend order) plus the ones whose
   * accounts we could read (`opened`). Keeps local renames and added accounts.
   */
  syncWallets: (names: string[], opened: ActiveWallet[]) => void;
  /** A wallet was opened with its PIN (onboarding, Welcome back, switch dialog): show its accounts and select one. */
  openWallet: (wallet: ActiveWallet, selectAddress?: string) => void;
  renameWallet: (from: string, to: string) => void;
  renameAccount: (address: string, name: string) => void;
  /** Adds a placeholder account (made-up address, $0.00) to a recovery-phrase wallet and selects it. */
  addAccount: (walletName: string, accountName: string) => void;
  removeWallet: (walletName: string) => void;
  removeAccount: (address: string) => void;
  selectAccount: (address: string) => void;
  /** Browser preview: a mock wallet's PIN was "entered", so it switches freely from now on. */
  markOpened: (walletId: string) => void;
  /** Locks all wallets in UI state (accounts hidden, no selected address). */
  lockAll: () => void;
  setAssetTab: (tab: AssetTab) => void;
  toggleNetworks: () => void;
}

/** Backend wallet → list entry, merged with what the list already had. Balances aren't wired yet: $0.00. */
function merge(
  id: string,
  opened: ActiveWallet | undefined,
  previous: MockWallet | undefined,
): MockWallet {
  if (!opened)
    return (
      previous ?? {
        id,
        name: id,
        kind: "mnemonic",
        accounts: [],
        accountsHidden: true,
      }
    );
  const extra =
    previous?.accounts.filter(
      (a) => !a.isAgent && !opened.accounts.some((b) => b.address === a.address),
    ) ?? [];
  return {
    id,
    name: previous?.name ?? opened.name,
    kind: opened.kind,
    opened: true, // its accounts are readable only because its PIN was entered
    accounts: [
      // Names come from the backend (renames are saved there); balances are loaded separately
      // (features/wallet/holdings.ts), so no balanceUsd here.
      ...opened.accounts.map((a) => ({ ...a })),
      ...extra, // accounts listed before that this refresh didn't return
      ...(opened.agent ? [{ index: -1, name: "Agent Account", address: opened.agent, isAgent: true }] : []),
    ],
  };
}

/** Keeps the selection if that account is still listed, otherwise `preferred`, otherwise the first account. */
function pickSelection(
  wallets: MockWallet[],
  preferred: (string | null | undefined)[],
): string | null {
  const all = wallets.flatMap((w) => w.accounts.map((a) => a.address));
  return (
    preferred.find((p): p is string => !!p && all.includes(p)) ?? all[0] ?? null
  );
}

/** The wallet an account belongs to. */
export function walletOf(
  wallets: MockWallet[],
  address: string | null,
): MockWallet | undefined {
  return address
    ? wallets.find((w) => w.accounts.some((a) => a.address === address))
    : undefined;
}

/** UI-only state for the home screen. No balances, PINs or other secrets live here. */
export const useWalletUiStore = create<WalletUiState>()((set) => ({
  isReal: false,
  selectedAddress: null,
  wallets: mockWallets,
  assetTab: "tokens",
  showNetworks: false,
  syncWallets: (names, opened) =>
    set((s) => {
      const previous = s.isReal ? s.wallets : [];
      const wallets = names.map((id) =>
        merge(
          id,
          opened.find((o) => o.name === id),
          previous.find((p) => p.id === id),
        ),
      );
      return {
        isReal: true,
        wallets,
        selectedAddress: pickSelection(wallets, [s.selectedAddress]),
      };
    }),
  openWallet: (wallet, selectAddress) =>
    set((s) => {
      const previous = s.isReal ? s.wallets : [];
      const listed = merge(
        wallet.name,
        wallet,
        previous.find((p) => p.id === wallet.name),
      );
      const wallets = previous.some((p) => p.id === wallet.name)
        ? previous.map((p) => (p.id === wallet.name ? listed : p))
        : [...previous, listed];
      return {
        isReal: true,
        wallets,
        selectedAddress: pickSelection(wallets, [
          selectAddress,
          wallet.accounts[0]?.address,
        ]),
        assetTab: "tokens",
      };
    }),
  renameWallet: (from, to) =>
    set((s) => ({
      wallets: s.wallets.map((w) => (w.name === from ? { ...w, name: to } : w)),
    })),
  renameAccount: (address, name) =>
    set((s) => ({
      wallets: s.wallets.map((w) => ({
        ...w,
        accounts: w.accounts.map((a) =>
          a.address === address ? { ...a, name } : a,
        ),
      })),
    })),
  addAccount: (walletName, accountName) =>
    set((s) => {
      const index =
        Math.max(
          0,
          ...s.wallets.flatMap((w) => w.accounts.map((a) => a.index)),
        ) + 1;
      const address = placeholderAddress(`${walletName}/${index}`);
      return {
        wallets: s.wallets.map((w) =>
          w.name === walletName && w.kind === "mnemonic" && !w.accountsHidden
            ? {
                ...w,
                accounts: [
                  ...w.accounts,
                  { index, name: accountName, address, balanceUsd: 0 },
                ],
              }
            : w,
        ),
        selectedAddress: address,
      };
    }),
  removeWallet: (walletName) =>
    set((s) => {
      const wallets = s.wallets.filter((w) => w.name !== walletName && w.id !== walletName);
      return {
        wallets,
        selectedAddress: pickSelection(wallets, [s.selectedAddress]),
      };
    }),
  removeAccount: (address) =>
    set((s) => {
      const wallets = s.wallets.map((w) => ({
        ...w,
        accounts: w.accounts.filter((a) => a.address !== address),
      }));
      return {
        wallets,
        selectedAddress: pickSelection(wallets, [s.selectedAddress]),
      };
    }),
  selectAccount: (selectedAddress) => set({ selectedAddress }),
  markOpened: (walletId) =>
    set((s) => ({
      wallets: s.wallets.map((w) =>
        (w.id ?? w.name) === walletId ? { ...w, opened: true } : w,
      ),
    })),
  lockAll: () =>
    set((s) => ({
      selectedAddress: null,
      wallets: s.isReal
        ? s.wallets.map((w) => ({ ...w, accounts: [], accountsHidden: true, opened: false }))
        : s.wallets,
    })),
  setAssetTab: (assetTab) => set({ assetTab }),
  toggleNetworks: () => set((s) => ({ showNetworks: !s.showNetworks })),
}));

/** A made-up, stable 0x address for UI-only accounts (FNV-1a hash stretched to 40 hex digits). Not a real key. */
function placeholderAddress(seed: string): string {
  let h = 0x811c9dc5;
  let hex = "";
  for (let round = 0; hex.length < 40; round++) {
    for (const ch of `${seed}#${round}`)
      h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    hex += h.toString(16).padStart(8, "0");
  }
  return `0x${hex.slice(0, 40)}`;
}
