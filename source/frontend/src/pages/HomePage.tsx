/**
 * Home screen (Figma "Home" frame + prototype interactions): wallet column on the left, Mittens
 * chat on the right, side menu that pushes the page over (frame and wallet switching: MainLayout).
 *
 * Shows every wallet on this computer (walletUiStore). Real wallets (desktop app) show their own
 * Sepolia balances from the backend (features/wallet/holdings.ts; amounts only, no prices yet), and
 * Send / Swap / Receive use the backend (features/actions). Mock wallets (browser preview) keep the
 * demo portfolio and flows. Scheduled payments are the real account's (schedulesStore; none on
 * demo wallets). NFTs are still demo data on every wallet (TODO(backend)). Buy is demo only (no fiat on-ramp).
 *
 * `view="accounts"` (side menu → Accounts & Wallets) swaps the wallet column for the accounts list.
 * Renames and new accounts only change the in-memory list (walletUiStore).
 */
import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { ACCOUNTS_PATH, PAY_PATH, readHomeNavState, SCHEDULES_PATH, useBackHome } from "@/app/navigation";
import { MainLayout, useAccountActions } from "@/components/MainLayout";
import { ActionPanel, type RealContext } from "@/features/actions";
import { ChatPanel } from "@/features/chat";
import { GiftFlow } from "@/features/gift";
import { onboardingPaths } from "@/features/onboarding";
import { pnlView, usePnl } from "@/features/portfolio";
import { RevokeDialog, ScheduledPaymentsCard } from "@/features/schedules";
import { useSchedulesStore } from "@/store/schedulesStore";
import {
  AccountsWallets,
  mockBalance,
  mockNfts,
  useCurrentAccount,
  useHoldings,
  useHoldingsStore,
  usePortfolioStore,
  valueUsd,
  WalletOverview,
  type QuickAction,
  type TokenHolding,
  type WalletBalance,
} from "@/features/wallet";
import { useLayoutStore } from "@/store/layoutStore";
import { priceOf, useMarketStore } from "@/store/marketStore";
import { useSettingsStore } from "@/features/settings/store";
import styles from "./HomePage.module.css";



/** Figma: the chat's prompts on the Accounts & Wallets screen. */
const accountsPrompts = ["What can I do on this page?", "How do I switch between accounts?", "How can I check my wallet balance?", "Can I rename an account or wallet?", "How do I add a new account?", "Can I remove an account from my wallet?"];

/** Total of the mock holdings, shown in ETH (at the mock ETH price) and converted to `currency`. */
function totalBalance(tokens: TokenHolding[], currency: string, fxRate: number | null): WalletBalance {
  const usd = tokens.reduce((sum, t) => sum + valueUsd(t), 0);
  const ethPrice = tokens.find((t) => t.symbol === "ETH")?.priceUsd ?? 1;
  const displayCurrency = fxRate !== null ? currency : "USD";
  return { eth: (usd / ethPrice).toFixed(2), usd: usd * (fxRate ?? 1), currency: displayCurrency, change24hPct: mockBalance.change24hPct };
}

/** Real wallets: the ETH balance as the headline, plus total portfolio value in the user's selected currency. */
function realBalance(
  tokens: TokenHolding[],
  loading: boolean,
  error: string | null,
  market: { live: Partial<Record<string, number>>; overview: import("@paws/core/market").MarketOverview | null },
  currency: string,
  fxRate: number | null,
): WalletBalance {
  // No ETH value (not read yet, or the read failed) is "—", never "0.00" (postmortem R-113).
  const eth = tokens.find((t) => t.symbol === "ETH")?.balance;
  const text = eth === undefined ? "—" : eth === 0 ? "0.00" : eth.toLocaleString("en-US", { maximumFractionDigits: eth >= 1 ? 4 : 6 });
  const ethPrice = priceOf(market, "ETH");
  const totalUsd = tokens.reduce((sum, t) => {
    const p = priceOf(market, t.symbol) ?? t.priceUsd ?? 0;
    return sum + t.balance * p;
  }, 0);
  const ethChange = market.overview?.rows.find((r) => r.symbol === "ETH")?.change["24h"] ?? 0;
  const displayCurrency = fxRate !== null ? currency : "USD";
  return {
    eth: text,
    usd: totalUsd * (fxRate ?? 1),
    currency: displayCurrency,
    change24hPct: ethChange ?? 0,
    usdKnown: ethPrice !== null,
    status: loading ? "Loading balances…" : error ? `Couldn't read balances: ${error}` : null,
  };
}

export default function HomePage({ view = "overview" }: { view?: "overview" | "accounts" }) {
  const location = useLocation();
  const navigate = useNavigate();
  const menuOpen = useLayoutStore((s) => s.menuOpen);
  const setMenuOpen = useLayoutStore((s) => s.setMenuOpen);
  const { isMock, account, currentWallet } = useCurrentAccount();

  const portfolio = usePortfolioStore((s) => s.tokens);
  const applyToPortfolio = usePortfolioStore((s) => s.apply);
  // Real wallets: the account's own Sepolia balances, reloaded whenever this screen shows or the
  // account changes. Mock wallets: the demo portfolio.
  const real = useHoldings(isMock ? undefined : account?.address);
  const loadHoldings = useHoldingsStore((s) => s.load);
  const address = account?.address;
  useEffect(() => {
    if (!isMock && address) void loadHoldings(address);
  }, [isMock, address, loadHoldings, location.key]);
  // One stable object per wallet + account: the flows key their effects (e.g. the swap quote) on it,
  // so a new object on every render would keep restarting them.
  const walletId = currentWallet ? (currentWallet.id ?? currentWallet.name) : null;
  const realContext = useMemo<RealContext | undefined>(
    () => (!isMock && walletId && address ? { walletId, isAgent: account?.isAgent, onSettled: () => void loadHoldings(address) } : undefined),
    [isMock, walletId, address, account?.isAgent, loadHoldings],
  );
  const currency = useSettingsStore((s) => s.currency);
  const live = useMarketStore((s) => s.live);
  const overview = useMarketStore((s) => s.overview);
  const fxRates = useMarketStore((s) => s.fxRates);
  const loadFx = useMarketStore((s) => s.loadFx);
  useEffect(() => useMarketStore.getState().start(), []);
  useEffect(() => {
    loadFx(currency);
  }, [currency, loadFx]);
  const fxRate = currency === "USD" ? 1 : (fxRates[currency] ?? null);
  const tokens = isMock ? portfolio : real.tokens;
  // Real wallets only, once their balances are read (the mock portfolio has no history).
  const pnl = usePnl(address, real.tokens, !isMock && real.loadedAt !== null);
  const pnlShown = useMemo(() => (pnl.status === "ready" ? pnlView(pnl.result, fxRate !== null ? currency : "USD", fxRate ?? 1) : null), [pnl, currency, fxRate]);
  const heldTokens = useMemo(() => tokens.filter((t) => t.balance > 0), [tokens]);
  const balance = useMemo(
    () =>
      isMock
        ? totalBalance(tokens, currency, fxRate)
        : realBalance(real.tokens, real.loadedAt === null && real.loading, real.loadedAt === null ? real.error : null, { live, overview }, currency, fxRate),
    [isMock, tokens, real, live, overview, currency, fxRate],
  );

  // Buy / Swap / Send / Receive replace the wallet column until closed (Figma prototype).
  const [activeAction, setActiveAction] = useState<QuickAction | null>(null);
  // Clicking the PAWS logo (a link to this page) or opening another screen also closes an open flow.
  // Other screens can open a flow here (Markets → Buy / Swap): navigate(HOME_PATH, { state: { action } }).
  const navState = readHomeNavState(location.state);
  const navAction = navState.action ?? (location.pathname === PAY_PATH ? "pay" : undefined);
  useEffect(() => setActiveAction(navAction ?? null), [location.key, navAction]);
  const incomingPayment = navState.payCode ? { code: navState.payCode, key: location.key } : null;

  const handleAction = (action: QuickAction) => {
    setMenuOpen(false);
    setActiveAction(action);
  };

  // Scheduled payments: this account's real ones, shared with the Scheduled payments screen
  // (schedulesStore), so a pause or cancel in one shows in the other. Reloaded when this screen shows.
  const payments = useSchedulesStore((s) => s.payments);
  const loadSchedules = useSchedulesStore((s) => s.load);
  const cancelSchedule = useSchedulesStore((s) => s.cancel);
  useEffect(() => void loadSchedules(isMock ? null : walletId, address ?? null), [isMock, walletId, address, loadSchedules, location.key]);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const revoking = payments.find((p) => p.id === revokingId) ?? null;

  const accountsView = view === "accounts";

  return (
    <MainLayout
      mittensPct={accountsView ? 40 : 60}
      mainClassName={accountsView ? `${styles.main} ${styles.accounts}` : styles.main}
      overlays={
        <RevokeDialog
          payment={revoking}
          walletId={walletId}
          onCancel={() => setRevokingId(null)}
          onConfirm={(id) => cancelSchedule(id)}
        />
      }
    >
      {accountsView && account ? (
        <AccountsColumn selectedAddress={account.address} />
      ) : activeAction && account ? (
        <ActionPanel
          key={activeAction}
          action={activeAction}
          tokens={tokens}
          address={account.address}
          real={realContext}
          onApply={applyToPortfolio}
          onClose={() => setActiveAction(null)}
          incoming={activeAction === "pay" ? incomingPayment : null}
          onPayRequest={() => setActiveAction("pay")}
          sendTo={activeAction === "send" ? navState.sendTo : undefined}
        >
          {activeAction === "gift" && <GiftFlow tokens={tokens} from={account.address} real={realContext} onClose={() => setActiveAction(null)} />}
        </ActionPanel>
      ) : (
        <WalletOverview
          compact={menuOpen}
          balance={balance}
          tokens={heldTokens}
          tokenPnl={pnl.status === "off" ? undefined : (pnlShown?.bySymbol ?? {})}
          totalPnl={pnlShown?.total ?? null}
          nfts={isMock ? mockNfts : []}
          onAction={handleAction}
          footer={<ScheduledPaymentsCard payments={payments} onRevoke={setRevokingId} onSeeAll={() => navigate(SCHEDULES_PATH)} />}
        />
      )}
      <ChatPanel
        key={location.key}
        initialDraft={navState.ask}
        raised={accountsView}
        suggestions={accountsView ? accountsPrompts : undefined}
      />
    </MainLayout>
  );
}

/** Accounts & Wallets list, wired to MainLayout's wallet switching and name dialogs. */
function AccountsColumn({ selectedAddress }: { selectedAddress: string }) {
  const navigate = useNavigate();
  const backHome = useBackHome();
  const { isMock, wallets } = useCurrentAccount();
  const { requestAccount, requestWallet, editName, requestRemoveWallet, requestRemoveAccount } = useAccountActions();
  return (
    <AccountsWallets
      wallets={wallets}
      selectedAddress={selectedAddress}
      onBack={backHome}
      onSelect={requestAccount}
      onOpenWallet={requestWallet}
      onRenameWallet={(wallet) => editName({ kind: "renameWallet", wallet })}
      onRenameAccount={(a) => editName({ kind: "renameAccount", address: a.address, name: a.name })}
      // The backend keeps a real wallet's first account (index 0) named "Account 1".
      renameBlockedReason={(a) => (!isMock && a.index === 0 ? "A wallet's first account keeps its name" : undefined)}
      onRemoveWallet={requestRemoveWallet}
      onRemoveAccount={(a) => requestRemoveAccount(a.address)}
      onAddAccount={(wallet) => editName({ kind: "addAccount", wallet })}
      onAddWallet={() => navigate(onboardingPaths.add, { state: { from: ACCOUNTS_PATH } })}
    />
  );
}
