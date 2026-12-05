// @pipeline ui
// The phone's menu pages: each desktop page's own panel, full screen, without the desktop sidebar or chat.
// Their data comes from the same Rust commands and embedded sidecar as on desktop.
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { Navigate, useNavigate, useParams, type RouteObject } from "react-router";
import type { HomeNavState } from "@/app/navigation";
import { Icon, type IconName } from "@/components/Icon";
import { motion } from "@/components/motion";
import { MainLayout, useAccountActions } from "@/components/MainLayout";
import { AddressBookPanel } from "@/features/contacts";
import { ConnectedAppsPanel } from "@/features/connectedApps";
import { TransactionHistoryPanel } from "@/features/history";
import { MarketsPanel, NewsPanel, TokenDetailPanel, useMarketTokens, useNews } from "@/features/markets";
import { NetworksPanel } from "@/features/networks";
import { NewScheduleForm, RevokeDialog, SchedulesPanel } from "@/features/schedules";
import { SpendingPanel } from "@/features/buckets";
import { onboardingPaths } from "@/features/onboarding";
import { MaxPrivacyPanel, PrivatePoolPanel, SettingsPanel, StealthAddressesPanel } from "@/features/settings";
import { SigningPanel } from "@/features/signing";
import { AccountsWallets, useCurrentAccount } from "@/features/wallet";
import { openExternal } from "@/lib/opener";
import { useSchedulesStore } from "@/store/schedulesStore";
import { HowPawsWorksPanel } from "@/pages/HowPawsWorksPage";

export const MENU = "/m/menu";
const HOME = "/m/home/mittens";

/**
 * Full screen, one column: the desktop panels size themselves to their container. Figma phone frames: 16 px side
 * margins, the 56 px nav bar 8 px below the status bar.
 */
function PhonePage({ children }: { children: ReactNode }) {
  return (
    <div data-phone-page style={{ minHeight: "var(--phone-height, 100dvh)", display: "grid", gridTemplateColumns: "minmax(0, 1fr)", alignContent: "start", gap: 16, padding: "8px 16px 32px", boxSizing: "border-box", background: "var(--paws-bg)", color: "var(--paws-text)", fontFamily: "var(--paws-font)" }}>
      {/* The wallet actions (switching, naming, the PIN prompt when a session ran out) as on desktop, without its header. */}
      <MainLayout bare>{children}</MainLayout>
    </div>
  );
}

function useBack(to = MENU) {
  const navigate = useNavigate();
  return () => navigate(to);
}

function Schedules() {
  const back = useBack();
  const { isMock, account, currentWallet } = useCurrentAccount();
  const { payments, past, loading, error, load, cancel } = useSchedulesStore();
  const address = isMock ? null : (account?.address ?? null);
  const walletId = currentWallet ? (currentWallet.id ?? currentWallet.name) : null;
  const owner = useMemo(() => (address && walletId ? { walletId, from: address } : null), [address, walletId]);
  const listWallet = isMock ? null : walletId;
  useEffect(() => void load(listWallet, address), [listWallet, address, load]);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  return (
    <PhonePage>
      <SchedulesPanel payments={payments} past={past} loading={loading} error={error} onBack={back} onRevoke={setRevokingId} />
      <NewScheduleForm owner={owner} onCreated={() => void load(listWallet, address)} />
      <RevokeDialog
        payment={payments.find((p) => p.id === revokingId) ?? null}
        onCancel={() => setRevokingId(null)}
        onConfirm={(id) => {
          setRevokingId(null);
          void cancel(id);
        }}
      />
    </PhonePage>
  );
}

function Markets() {
  const navigate = useNavigate();
  const { symbol } = useParams();
  const data = useMarketTokens();
  const allNews = useNews();
  const [tab, setTab] = useState<"markets" | "news">("markets");
  const token = symbol && data.status === "ready" ? data.tokens.find((t) => t.symbol.toLowerCase() === symbol.toLowerCase()) : undefined;
  if (symbol && data.status === "ready" && !token) return <Navigate to="/m/markets" replace />;
  const news = token && allNews.status === "ready" ? { ...allNews, items: allNews.items.filter((n) => n.symbols.includes(token.symbol)) } : allNews;
  // Ask hands the headline to the Home chat's composer (not sent), as on desktop.
  const newsPanel = (
    <NewsPanel
      key={token?.symbol ?? "all"}
      title={token ? `${token.symbol} news` : "News"}
      news={news}
      onRead={(n) => n.url && void openExternal(n.url)}
      onAsk={(n) => navigate(HOME, { state: { ask: `What does this news mean for me: "${n.title}" (${n.source})?` } satisfies HomeNavState })}
    />
  );
  if (token) {
    return (
      <PhonePage>
        <TokenDetailPanel token={token} onBack={() => navigate("/m/markets")} onBuy={() => navigate("/m/buy")} onSwap={() => navigate("/m/swap")} />
        {newsPanel}
      </PhonePage>
    );
  }
  // Figma "Phone / Markets and news": one nav bar, then Markets / News tabs (MarketsPanel's own back and title are hidden on the phone).
  return (
    <PhonePage>
      <PageHeader title="Markets and news" onBack={() => navigate(MENU)} />
      <div role="tablist" aria-label="Markets and news" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", marginTop: -4 }}>
        {(["markets", "news"] as const).map((id) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} style={{ height: 48, padding: 0, border: 0, background: "transparent", textAlign: "left", color: tab === id ? "var(--paws-primary)" : "var(--paws-text)", font: `${tab === id ? 600 : 400} 20px/26px var(--paws-font)` }}>
            <span style={{ position: "relative", display: "inline-block", paddingBottom: 9 }}>
              {id === "markets" ? "Markets" : "News"}
              {tab === id && <motion.span layoutId="markets-tab" transition={{ type: "spring", stiffness: 500, damping: 38 }} style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 2, borderRadius: 1, background: "var(--paws-primary)" }} />}
            </span>
          </button>
        ))}
      </div>
      {tab === "markets" ? <MarketsPanel data={data} onBack={() => navigate(MENU)} onOpen={(s) => navigate(`/m/markets/${s}`)} /> : newsPanel}
    </PhonePage>
  );
}

/** Accounts & Wallets, as the desktop Home shows it, wired to the wallet actions of MainLayout (bare). */
function AccountsBody() {
  const navigate = useNavigate();
  const { isMock, wallets, account } = useCurrentAccount();
  const { requestAccount, requestWallet, editName, requestRemoveWallet, requestRemoveAccount } = useAccountActions();
  return (
    <AccountsWallets
      wallets={wallets}
      selectedAddress={account?.address ?? ""}
      onBack={() => navigate(MENU)}
      onSelect={requestAccount}
      onOpenWallet={requestWallet}
      onRenameWallet={(wallet) => editName({ kind: "renameWallet", wallet })}
      onRenameAccount={(a) => editName({ kind: "renameAccount", address: a.address, name: a.name })}
      // The backend keeps a real wallet's first account (index 0) named "Account 1".
      renameBlockedReason={(a) => (!isMock && a.index === 0 ? "A wallet's first account keeps its name" : undefined)}
      onRemoveWallet={requestRemoveWallet}
      onRemoveAccount={(a) => requestRemoveAccount(a.address)}
      onAddAccount={(wallet) => editName({ kind: "addAccount", wallet })}
      onAddWallet={() => navigate(onboardingPaths.add, { state: { from: "/m/accounts" } })}
      onConnectHardware={() => navigate(onboardingPaths.hardware)}
    />
  );
}

function Accounts() {
  return (
    <PhonePage>
      <AccountsBody />
    </PhonePage>
  );
}

function Panel({ of: Of }: { of: (props: { onBack: () => void }) => ReactNode }) {
  return (
    <PhonePage>
      <Of onBack={useBack()} />
    </PhonePage>
  );
}

/** Privacy → Max privacy; its "Manage stealth addresses" opens the Stealth addresses page. */
function MaxPrivacy() {
  const navigate = useNavigate();
  return (
    <PhonePage>
      <MaxPrivacyPanel onBack={useBack()} onOpenStealth={() => navigate("/m/privacy/stealth")} />
    </PhonePage>
  );
}

/** Help: the questions people ask most go to Mittens on Home (typed in, not sent), and How PAWS works. */
const HELP_PROMPTS = ["How do I send money?", "What can Mittens do?", "How is my data kept private?", "What happens if a transaction fails?", "How do I recover my wallet?"];
const helpRow: CSSProperties = { display: "flex", alignItems: "center", gap: 12, width: "100%", minHeight: 56, padding: "12px 16px", boxSizing: "border-box", border: "1px solid var(--paws-border)", borderRadius: 14, background: "var(--paws-surface)", color: "var(--paws-text)", font: "500 16px/21px var(--paws-font)", textAlign: "left" };

function Help() {
  const navigate = useNavigate();
  return (
    <PhonePage>
      <PageHeader title="Help" onBack={() => navigate(MENU)} />
      <button type="button" style={helpRow} onClick={() => navigate("/m/how-paws-works")}>
        <Icon name="info" size={22} strokeWidth={2} style={{ color: "var(--paws-primary)" }} />
        <span style={{ flex: 1 }}>How PAWS works</span>
        <Icon name="chevronRight" size={18} />
      </button>
      <h2 style={{ margin: "8px 0 0", font: "600 17px/22px var(--paws-font)" }}>Ask Mittens</h2>
      {HELP_PROMPTS.map((ask) => (
        <button key={ask} type="button" style={helpRow} onClick={() => navigate(HOME, { state: { ask } satisfies HomeNavState })}>
          <span style={{ flex: 1 }}>{ask}</span>
          <Icon name="arrowUpRight" size={18} style={{ color: "var(--paws-primary)" }} />
        </button>
      ))}
    </PhonePage>
  );
}

/** A page's top bar: back to the Menu, the title centred (Figma phone frames: 56 px, 16 px margins). */
function PageHeader({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "44px minmax(0, 1fr) 44px", alignItems: "center", gap: 4, minHeight: 56 }}>
      <button type="button" onClick={onBack} aria-label="Back to menu" style={{ display: "grid", placeItems: "center", width: 44, height: 44, padding: 0, border: 0, borderRadius: 8, background: "transparent", color: "var(--paws-text)" }}>
        <Icon name="back" strokeWidth={2.2} style={{ width: 24, height: 24 }} />
      </button>
      <h1 style={{ margin: 0, font: "600 20px/25px var(--paws-font)", textAlign: "center" }}>{title}</h1>
    </div>
  );
}

/** The Menu's groups, in the desktop side menu's order (app/navigation.ts sideMenu). */
export const MENU_SECTIONS = ["Wallets", "Finance", "Payments", "Privacy", "Preferences", "Help"] as const;

/**
 * Every phone page and its Menu row. The desktop's AI agents and payments page is not here: its zkAPI credits are
 * desktop only (app/providers.tsx).
 */
export const MENU_PAGES: readonly { path: string; label: string; icon: IconName; section: (typeof MENU_SECTIONS)[number]; element: ReactNode }[] = [
  { path: "/m/accounts", label: "Accounts & Wallets", icon: "wallet", section: "Wallets", element: <Accounts /> },
  { path: "/m/connected-apps", label: "Connected apps", icon: "link", section: "Wallets", element: <Panel of={ConnectedAppsPanel} /> },
  { path: "/m/networks", label: "Networks", icon: "globe", section: "Wallets", element: <Panel of={NetworksPanel} /> },
  { path: "/m/address-book", label: "Address book", icon: "contact", section: "Wallets", element: <Panel of={AddressBookPanel} /> },
  { path: "/m/history", label: "Transaction history", icon: "clock", section: "Wallets", element: <Panel of={TransactionHistoryPanel} /> },
  { path: "/m/signings", label: "Signings", icon: "pencil", section: "Wallets", element: <Panel of={SigningPanel} /> },
  { path: "/m/markets", label: "Markets and news", icon: "chart", section: "Finance", element: <Markets /> },
  { path: "/m/spending", label: "Spending", icon: "pieChart", section: "Finance", element: <Panel of={SpendingPanel} /> },
  { path: "/m/schedules", label: "Scheduled payments", icon: "calendar", section: "Payments", element: <Schedules /> },
  { path: "/m/privacy/max", label: "Max privacy", icon: "lock", section: "Privacy", element: <MaxPrivacy /> },
  { path: "/m/privacy/stealth", label: "Stealth addresses", icon: "shield", section: "Privacy", element: <Panel of={StealthAddressesPanel} /> },
  { path: "/m/privacy/pool", label: "Private pool", icon: "shield", section: "Privacy", element: <Panel of={PrivatePoolPanel} /> },
  { path: "/m/settings", label: "Settings", icon: "settings", section: "Preferences", element: <Panel of={SettingsPanel} /> },
  { path: "/m/help", label: "Help", icon: "help", section: "Help", element: <Help /> },
  { path: "/m/how-paws-works", label: "How PAWS works", icon: "info", section: "Help", element: <Panel of={HowPawsWorksPanel} /> },
];

export const pageRoutes: RouteObject[] = [
  ...MENU_PAGES.map(({ path, element }) => ({ path, element })),
  { path: "/m/markets/:symbol", element: <Markets /> },
];
