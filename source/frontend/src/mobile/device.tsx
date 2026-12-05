// @pipeline ui
// The phone build's routes: the desktop onboarding (wired to the Rust wallet core and SQLCipher), the desktop
// Send / Swap / Receive flows (signed in Rust, prepared by the embedded Node sidecar), then the wireframe screens.
// Home shows the opened wallet's public name and address.
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate, type RouteObject } from "react-router";
import { MOBILE_ROUTES } from "@/app/mobileRoutes";
import { HOME_PATH, readHomeNavState } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ActionPanel, FlowHeaderSlot, type RealContext } from "@/features/actions";
import { GiftFlow } from "@/features/gift";
import { pnlView, usePnl } from "@/features/portfolio";
import { NotificationBell, notificationApi } from "@/features/notifications";
import { OnboardingGate, onboardingPaths, onboardingRoutes } from "@/features/onboarding";
import { TokenList, useCurrentAccount, useHoldings, useHoldingsStore, useLoadHoldings, type QuickAction } from "@/features/wallet";
import { useSettingsStore } from "@/features/settings/store";
import { CopiedTag } from "@/components/CopiedTag";
import { Icon, type IconName } from "@/components/Icon";
import { copyText } from "@/lib/clipboard";
import { priceOf, useMarketStore } from "@/store/marketStore";
import { useWalletUiStore } from "@/store/walletUiStore";
import { ChatPanel } from "@/features/chat";
import { AnimatePresence, motion } from "@/components/motion";
import { FigmaScreen, type FigmaLink, type FigmaTexts } from "./FigmaRender";
import { coreScreen } from "./figma/coreScreens";
import { pageRoutes } from "./pages";
import { PhoneMenu } from "./PhoneMenu";
import { ScanQr } from "./ScanQr";

const short = (address: string) => `${address.slice(0, 5)}…${address.slice(-4)}`;

type WalletUi = Pick<ReturnType<typeof useWalletUiStore.getState>, "isReal" | "wallets" | "selectedAddress">;

/** The wireframe's placeholder wallet text → the opened wallet (names and address only; never a secret). */
export function walletTexts({ isReal, wallets, selectedAddress }: WalletUi): FigmaTexts {
  // The store starts with the browser preview's mock wallets; only a wallet opened with its PIN is shown.
  const opened = isReal ? wallets.filter((w) => w.opened && !w.accountsHidden) : [];
  const pick =
    opened.flatMap((w) => w.accounts.map((a) => ({ w, a }))).find(({ a }) => a.address === selectedAddress) ??
    opened.flatMap((w) => w.accounts.slice(0, 1).map((a) => ({ w, a })))[0];
  if (!pick) return {};
  return {
    "(Wallet ka naam)": pick.w.name,
    "(Account ka naam)": pick.a.name,
    "0x71C…9A4E": short(pick.a.address),
  };
}

const topBarText: CSSProperties = { margin: 0, padding: 0, border: 0, background: "none", color: "var(--paws-text)", font: "inherit", textAlign: "left" };

/**
 * Home's top bar, live (the wireframe draws it flat): Menu, the account picker and the address with copy.
 * The picker lists the accounts of wallets opened this session; only public names and addresses are shown.
 */
/** Once per launch: Android asks for notification permission only from a visible screen, so Home asks (Rust's worker can't). */
let askedNotifications = false;

function HomeTopBar() {
  const { isReal, wallets, selectedAddress, selectAccount } = useWalletUiStore();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const opened = isReal ? wallets.filter((w) => w.opened && !w.accountsHidden) : [];
  const all = opened.flatMap((w) => w.accounts.map((a) => ({ wallet: w.name, ...a })));
  const current = all.find((a) => a.address === selectedAddress) ?? all[0];
  const walletOpen = Boolean(current);
  useEffect(() => {
    if (!walletOpen || askedNotifications) return;
    askedNotifications = true;
    // Prompts only if the user hasn't answered; then the notifications waiting for the answer are shown.
    void notificationApi.requestPermission().catch(() => {});
  }, [walletOpen]);
  const copy = () => {
    if (!current) return;
    void copyText(current.address).then((ok) => {
      setCopied(ok);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div style={{ position: "absolute", left: 16, top: 62, width: 370, height: 56, display: "flex", alignItems: "center", gap: 4, zIndex: 15, color: "var(--paws-text)", fontFamily: "var(--paws-font)" }}>
      <a href="#/m/menu" aria-label="Menu" style={{ flex: "none", width: 44, height: 44, display: "grid", placeItems: "center", color: "inherit" }}>
        <Icon name="menu" size={24} strokeWidth={2} />
      </a>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={all.length === 0}
        onClick={() => setOpen((o) => !o)}
        style={{ ...topBarText, flex: 1, minWidth: 0, height: 48, display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}
      >
        <span style={{ minWidth: 0, flex: 1 }}>
          <span style={{ display: "block", fontSize: 14, lineHeight: "17px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{current?.wallet ?? "No wallet open"}</span>
          <span style={{ display: "block", fontSize: 15, lineHeight: "20px", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{current?.name ?? ""}</span>
        </span>
        <Icon name="chevronDown" size={16} strokeWidth={2.4} />
      </button>
      <button
        type="button"
        aria-label={copied ? "Address copied" : "Copy address"}
        disabled={!current}
        onClick={copy}
        style={{ ...topBarText, flex: "none", height: 44, boxSizing: "border-box", padding: "0 10px", display: "flex", alignItems: "center", gap: 8, borderRadius: 6, background: "var(--paws-surface-strong)", border: "1px solid var(--paws-border)", fontFamily: "var(--paws-mono, 'Roboto Mono', ui-monospace, monospace)", fontSize: 16, cursor: "pointer" }}
      >
        <span>{current ? short(current.address) : "—"}</span>
        <Icon name="copy" size={16} strokeWidth={2} />
      </button>
      {/* Notifications: the list, and an in-app notice when the phone couldn't show one (NotificationBell). */}
      <NotificationBell />
      {copied && (
        <div style={{ position: "absolute", right: 0, top: 54, zIndex: 20 }}>
          <CopiedTag />
        </div>
      )}
      <AnimatePresence>
        {open && (
          <motion.div role="menu" initial={{ opacity: 0, y: -6, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -6, scale: 0.97 }} transition={{ duration: 0.16, ease: "easeOut" }} style={{ position: "absolute", left: 40, top: 56, width: 300, maxHeight: 320, overflowY: "auto", padding: 6, borderRadius: 14, background: "var(--paws-surface)", border: "1px solid var(--paws-border)", boxShadow: "0 8px 24px rgba(0,0,0,.25)", transformOrigin: "top left", zIndex: 20 }}>
            {all.map((a) => (
              <button
                key={a.address}
                type="button"
                role="menuitemradio"
                aria-checked={a.address === current?.address}
                onClick={() => {
                  selectAccount(a.address);
                  setOpen(false);
                }}
                style={{ ...topBarText, display: "block", width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 8, cursor: "pointer", background: a.address === current?.address ? "var(--paws-surface-strong)" : "none" }}
              >
                <span style={{ display: "block", fontSize: 16, fontWeight: 600 }}>{a.name}</span>
                <span style={{ display: "block", fontSize: 14, color: "var(--paws-muted)" }}>{a.wallet} · {short(a.address)}</span>
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

const HOME_PATHS = new Set(["/m/home/mittens", "/m/home/tokens", "/m/home/nfts"]);

const TABS = [
  ["Mittens", "/m/home/mittens"],
  ["Tokens", "/m/home/tokens"],
  ["NFTs", "/m/home/nfts"],
] as const;

/** Home's lower panel (the mockup): a warm panel, full width, with a scrolling tab bar whose current tab is the biggest. */
function HomePanel({ active, scroll = false, children }: { active: string; scroll?: boolean; children: ReactNode }) {
  return (
    <div style={{ position: "absolute", left: 0, top: 268, width: 402, height: "calc(606px + var(--m-slack, 0px))", zIndex: 4, display: "flex", flexDirection: "column", background: "var(--color-panel-warm-from)", borderRadius: "24px 24px 0 0", fontFamily: "var(--paws-font)" }}>
      <div role="tablist" style={{ display: "flex", alignItems: "center", gap: 8, padding: "16px 16px 12px", borderBottom: "1px solid var(--paws-border)", overflowX: "auto", scrollbarWidth: "none", scrollSnapType: "x mandatory", flex: "none" }}>
        {TABS.map(([label, to]) => {
          const on = to === active;
          return (
            <a key={to} role="tab" aria-selected={on} href={`#${to}`} style={{ position: "relative", flex: "none", scrollSnapAlign: "start", padding: "9px 20px", borderRadius: 12, color: on ? "var(--paws-primary-text)" : "var(--paws-muted)", font: "600 17px/22px var(--paws-font)", textDecoration: "none", transition: "color .2s ease" }}>
              {on && <motion.span layoutId="home-tab" transition={{ type: "spring", stiffness: 500, damping: 38 }} style={{ position: "absolute", inset: 0, borderRadius: 12, background: "var(--paws-primary)" }} />}
              <span style={{ position: "relative" }}>{label}</span>
            </a>
          );
        })}
      </div>
      {/* data-phone-chat: the chat's phone-sized type and spacing (mobile/fonts.css) instead of the window-scaled desktop ones. */}
      <div data-phone-chat style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", padding: "0 16px 34px", overflowY: scroll ? "auto" : undefined, scrollbarWidth: "none" }}>
        {children}
      </div>
    </div>
  );
}

/**
 * Home's real numbers, read as on desktop (pages/HomePage.tsx): the account's Sepolia balances through the shared
 * block poller → the sidecar's rpc.read → Tor, and prices from the market store. Replaces the wireframe's
 * placeholder balance texts; nothing is shown for the demo (mock) wallets.
 */
function useHomeData() {
  const { isMock, account } = useCurrentAccount();
  const address = isMock ? undefined : account?.address;
  const real = useHoldings(address);
  // Read now, then on every new block: a read that fails while Tor is still starting recovers by itself.
  useLoadHoldings(address ? [address] : [], true);
  const currency = useSettingsStore((s) => s.currency);
  const live = useMarketStore((s) => s.live);
  const overview = useMarketStore((s) => s.overview);
  const fxRates = useMarketStore((s) => s.fxRates);
  const loadFx = useMarketStore((s) => s.loadFx);
  useEffect(() => useMarketStore.getState().start(), []);
  useEffect(() => {
    loadFx(currency);
  }, [currency, loadFx]);
  const fx = currency === "USD" ? 1 : (fxRates[currency] ?? null);
  // Estimated cost and P&L per token, as on the desktop home (features/portfolio).
  const pnl = usePnl(address, real.tokens, real.loadedAt !== null);
  const pnlShown = useMemo(() => (pnl.status === "ready" ? pnlView(pnl.result, fx !== null ? currency : "USD", fx ?? 1) : null), [pnl, currency, fx]);
  if (!address) return { texts: {} as FigmaTexts, hero: null, held: [], tokenPnl: undefined };
  const shown = fx !== null ? currency : "USD";
  const eth = real.tokens.find((t) => t.symbol === "ETH")?.balance ?? 0;
  const totalUsd = real.tokens.reduce((sum, t) => sum + t.balance * (priceOf({ live, overview }, t.symbol) ?? t.priceUsd ?? 0), 0);
  const change = overview?.rows.find((r) => r.symbol === "ETH")?.change["24h"] ?? 0;
  return {
    // The wireframe's own balance lines give way to the live card (HomeHero).
    texts: { "0.00 ETH": "", "$0.00 USD": "", "+2.4%": "" } satisfies FigmaTexts,
    hero: {
      // Until the first read succeeds this is "loading", errors included: Tor may still be starting, and the block poller retries by itself.
      loading: real.loadedAt === null,
      total: new Intl.NumberFormat("en-US", { style: "currency", currency: shown }).format(totalUsd * (fx ?? 1)),
      eth: `${eth === 0 ? "0.00" : eth.toLocaleString("en-US", { maximumFractionDigits: eth >= 1 ? 4 : 6 })} ETH`,
      change,
    },
    held: real.tokens.filter((t) => t.balance > 0),
    tokenPnl: pnl.status === "off" ? undefined : (pnlShown?.bySymbol ?? {}),
  };
}

/** Home's balance card, between the top bar and the actions tab: the account's total, its ETH and ETH's 24 h change. */
function HomeHero({ hero }: { hero: NonNullable<ReturnType<typeof useHomeData>["hero"]> }) {
  const up = hero.change >= 0;
  const bar = (width: number, height: number) => (
    <motion.span aria-hidden="true" animate={{ opacity: [0.35, 0.7, 0.35] }} transition={{ duration: 1.4, repeat: Infinity }} style={{ display: "block", width, height, borderRadius: 8, background: "rgba(255,255,255,.35)" }} />
  );
  return (
    <motion.section
      aria-label="Balance"
      aria-busy={hero.loading}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: "easeOut" }}
      style={{ position: "absolute", left: 16, top: 122, width: 370, height: 90, boxSizing: "border-box", padding: "14px 18px", display: "flex", flexDirection: "column", justifyContent: "space-between", borderRadius: 20, background: "var(--paws-primary)", color: "var(--paws-primary-text)", boxShadow: "0 10px 24px color-mix(in srgb, var(--paws-primary) 30%, transparent)", zIndex: 5, fontFamily: "var(--paws-font)", overflow: "hidden" }}
    >
      <span style={{ font: "500 13px/16px var(--paws-font)", opacity: 0.85 }}>Total balance · Sepolia</span>
      {hero.loading ? (
        <>
          {bar(150, 28)}
          {bar(110, 14)}
        </>
      ) : (
        <>
          <span style={{ font: "700 28px/32px var(--paws-font)", letterSpacing: "-0.01em" }}>{hero.total}</span>
          <span style={{ display: "flex", alignItems: "center", gap: 8, font: "500 14px/18px var(--paws-font)" }}>
            <span style={{ opacity: 0.9 }}>{hero.eth}</span>
            <span aria-label={`ETH ${up ? "up" : "down"} ${Math.abs(hero.change).toFixed(1)}% in 24 hours`} style={{ padding: "1px 8px", borderRadius: 999, background: "rgba(255,255,255,.2)", font: "600 12px/18px var(--paws-font)" }}>
              {up ? "▲" : "▼"} {Math.abs(hero.change).toFixed(1)}%
            </span>
          </span>
        </>
      )}
    </motion.section>
  );
}

/** The Tokens tab's live list (the wireframe's own rows are placeholders). */
function HomeTokens({ tokens, pnl }: { tokens: ReturnType<typeof useHomeData>["held"]; pnl: ReturnType<typeof useHomeData>["tokenPnl"] }) {
  const showNetworks = useWalletUiStore((s) => s.showNetworks);
  const toggleNetworks = useWalletUiStore((s) => s.toggleNetworks);
  return <TokenList tokens={tokens} showNetworks={showNetworks} onToggleNetworks={toggleNetworks} pnl={pnl} />;
}

/** Home's actions (the mockup): a pull-down drawer under a divider with all six actions (Scan QR opens the camera). */
const DRAWER_ACTIONS: readonly { label: string; to: string; icon: IconName; color: string }[] = [
  { label: "Swap", to: "/m/swap", icon: "swapVertical", color: "#9b94e8" },
  { label: "Send", to: "/m/send", icon: "arrowUpRight", color: "#3fb8b3" },
  { label: "Buy", to: "/m/buy", icon: "dollar", color: "var(--paws-text)" },
  { label: "Receive", to: "/m/receive", icon: "arrowDownLeft", color: "#e0805a" },
  { label: "Gift", to: "/m/gift", icon: "gift", color: "#4fbf8b" },
  { label: "Scan QR", to: "/m/scan", icon: "qr", color: "var(--paws-primary)" },
];
const DRAWER_TOP = 230;

/** The divider with a hanging tab: tap it, or drag it down, to pull the drawer to half the screen. */
function HomeDrawer() {
  const [open, setOpen] = useState(false);
  const [startY, setStartY] = useState<number | null>(null);
  return (
    <>
      <div style={{ position: "absolute", left: 0, top: DRAWER_TOP, width: 402, height: 1, background: "var(--paws-border)", zIndex: 7 }} />
      <button
        type="button"
        aria-label={open ? "Close actions" : "Open actions"}
        aria-expanded={open}
        onPointerDown={(e) => setStartY(e.clientY)}
        onPointerUp={(e) => {
          if (startY === null) return;
          const dy = e.clientY - startY;
          setStartY(null);
          if (Math.abs(dy) < 10) setOpen((o) => !o);
          else setOpen(dy > 0);
        }}
        style={{ position: "absolute", left: 161, top: DRAWER_TOP, width: 80, height: 30, zIndex: 9, padding: 0, display: "grid", placeItems: "center", border: "1px solid var(--paws-border)", borderTop: 0, borderRadius: "0 0 40px 40px", background: "var(--paws-bg)", color: "var(--paws-text)", touchAction: "none", cursor: "pointer" }}
      >
        <motion.span style={{ display: "grid" }} animate={{ rotate: open ? 180 : 0 }} transition={{ type: "spring", stiffness: 400, damping: 28 }}>
          <Icon name="chevronDown" size={24} strokeWidth={2.2} />
        </motion.span>
      </button>
      <AnimatePresence>
        {open && (
          <>
            <motion.div key="shade" onClick={() => setOpen(false)} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }} style={{ position: "absolute", left: 0, top: DRAWER_TOP, width: 402, height: `calc(874px + var(--m-slack, 0px) - ${DRAWER_TOP}px)`, background: "rgba(0,0,0,.45)", zIndex: 7 }} />
            <motion.div
              key="actions"
              role="menu"
              initial={{ clipPath: "inset(0 0 100% 0 round 0 0 24px 24px)" }}
              animate={{ clipPath: "inset(0 0 0% 0 round 0 0 24px 24px)" }}
              exit={{ clipPath: "inset(0 0 100% 0 round 0 0 24px 24px)" }}
              transition={{ type: "spring", stiffness: 380, damping: 36 }}
              style={{ position: "absolute", left: 0, top: DRAWER_TOP + 1, width: 402, height: `calc((874px + var(--m-slack, 0px)) / 2 - ${DRAWER_TOP}px)`, boxSizing: "border-box", padding: "36px 16px 14px", display: "grid", gridTemplateColumns: "1fr 1fr", gridAutoRows: "1fr", gap: 10, background: "var(--paws-bg)", borderRadius: "0 0 24px 24px", boxShadow: "0 12px 24px rgba(0,0,0,.12)", zIndex: 8, fontFamily: "var(--paws-font)" }}
            >
              {DRAWER_ACTIONS.map((a, i) => (
                <motion.a
                  key={a.to}
                  role="menuitem"
                  href={`#${a.to}`}
                  onClick={() => setOpen(false)}
                  initial={{ opacity: 0, y: -8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.2, delay: 0.04 + i * 0.03 }}
                  whileTap={{ scale: 0.96 }}
                  style={{ display: "flex", alignItems: "center", gap: 12, padding: "0 14px", borderRadius: 14, border: "1px solid var(--paws-border)", background: "var(--paws-surface-strong)", color: "var(--paws-text)", font: "600 16px/20px var(--paws-font)", textDecoration: "none" }}
                >
                  <Icon name={a.icon} size={22} strokeWidth={2} style={{ color: a.color }} />
                  {a.label}
                </motion.a>
              ))}
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </>
  );
}

function PhoneScreen({ nodeId, links, home = false, chat = false, tokens = false }: { nodeId: string; links: readonly FigmaLink[]; home?: boolean; chat?: boolean; tokens?: boolean }) {
  const data = useHomeData();
  // A question handed over from another screen (Help, a news story): typed into the composer, not sent.
  const { ask } = readHomeNavState(useLocation().state);
  return (
    <MainLayout bare>
    <FigmaScreen
      screen={useMemo(() => coreScreen(nodeId), [nodeId])}
      // The live top bar owns the Menu hit area.
      links={home ? [] : links}
      texts={{ ...walletTexts(useWalletUiStore()), ...(home ? data.texts : {}) }}
      device
      home={home}
      liveChat={chat || tokens}
      overlay={
        home ? (
          <>
            <HomeTopBar />
            {data.hero && <HomeHero hero={data.hero} />}
            {chat && (
              <HomePanel active="/m/home/mittens">
                <ChatPanel initialDraft={ask} />
              </HomePanel>
            )}
            {tokens && (
              <HomePanel active="/m/home/tokens" scroll>
                <HomeTokens tokens={data.held} pnl={data.tokenPnl} />
              </HomePanel>
            )}
            {!chat && !tokens && (
              <HomePanel active="/m/home/nfts">
                <p style={{ margin: "24px 0", color: "var(--paws-muted)", font: "400 16px/22px var(--paws-font)", textAlign: "center" }}>No NFTs yet.</p>
              </HomePanel>
            )}
            <HomeDrawer />
          </>
        ) : undefined
      }
    />
    </MainLayout>
  );
}

const HOME = "/m/home/mittens";
const HOME_NODE = "945:30341";
/** Wireframe screens the phone replaces with the real, wired flow. */
const WIRED: Partial<Record<string, QuickAction>> = { "/m/send": "send", "/m/swap": "swap", "/m/receive": "receive" };

/** Send and paying a request live together on the Send screen; asking to be paid is a button on Receive. */
const SEND_TABS = [
  ["send", "Send", "/m/send"],
  ["pay", "Pay a request", "/m/pay"],
] as const;
function SendTabs({ active }: { active: string }) {
  const navigate = useNavigate();
  return (
    <div role="tablist" aria-label="Send" style={{ position: "relative", display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 4, padding: 4, borderRadius: 14, background: "var(--paws-surface-strong)", border: "1px solid var(--paws-border)", flex: "none" }}>
      {SEND_TABS.map(([id, label, to]) => (
        <button key={id} type="button" role="tab" aria-selected={id === active} onClick={() => navigate(to, { replace: true })} style={{ position: "relative", height: 40, border: 0, borderRadius: 10, background: "transparent", color: id === active ? "var(--paws-primary-text)" : "var(--paws-text)", font: "600 15px/20px var(--paws-font)", transition: "color .2s ease" }}>
          {id === active && <motion.span layoutId="send-tab" transition={{ type: "spring", stiffness: 500, damping: 38 }} style={{ position: "absolute", inset: 0, borderRadius: 10, background: "var(--paws-primary)" }} />}
          <span style={{ position: "relative" }}>{label}</span>
        </button>
      ))}
    </div>
  );
}

/** The desktop Send / Swap / Receive flow for the opened account, full screen (the same signing path as desktop). */
function PhoneAction({ action }: { action: QuickAction }) {
  const navigate = useNavigate();
  const location = useLocation();
  const scanned = (location.state as { link?: unknown } | null)?.link;
  const { isMock, account, currentWallet } = useCurrentAccount();
  const address = isMock ? undefined : account?.address;
  const holdings = useHoldings(address);
  const load = useHoldingsStore((s) => s.load);
  useEffect(() => {
    if (address) void load(address);
  }, [address, load]);
  const walletId = currentWallet ? (currentWallet.id ?? currentWallet.name) : null;
  // One stable object per wallet + account: the flows key their effects (e.g. the swap quote) on it.
  const real = useMemo<RealContext | undefined>(
    () => (walletId && address ? { walletId, onSettled: () => void load(address) } : undefined),
    [walletId, address, load],
  );
  // Only a wallet opened with its PIN; the demo wallets never reach a phone screen that can sign.
  if (!address || !real) return <Navigate to={onboardingPaths.unlock} replace />;
  const inSend = action === "send" || action === "pay";
  return (
    // Figma phone frames: 16 px side margins, the 56 px nav bar 8 px below the status bar, the main button at the bottom.
    <div style={{ minHeight: "var(--phone-height, 100dvh)", display: "flex", flexDirection: "column", padding: "8px 16px 16px", boxSizing: "border-box", background: "var(--paws-bg)" }}>
      <MainLayout bare>
        {/* Send and Pay a request switch under the flow's own header, not above it. */}
        <FlowHeaderSlot.Provider value={inSend ? <SendTabs active={action} /> : null}>
        <ActionPanel action={action} tokens={holdings.tokens} address={address} real={real} onApply={() => {}} onClose={() => navigate(HOME)} incoming={typeof scanned === "string" ? { code: scanned, key: location.key } : null}>
          {action === "gift" && <GiftFlow tokens={holdings.tokens} from={address} real={real} onClose={() => navigate(HOME)} />}
        </ActionPanel>
        </FlowHeaderSlot.Provider>
      </MainLayout>
    </div>
  );
}

export const phoneRoutes: RouteObject[] = [
  { path: "/onboarding", children: onboardingRoutes },
  // Ready and Unlock land on the desktop home path; the phone's home is the Mittens frame.
  { path: HOME_PATH, element: <Navigate to={HOME} replace /> },
  // The wired onboarding replaces the static onboarding frames (those stay in the desktop preview).
  // Menu pages: the desktop panels (they replace the static Settings frame).
  ...pageRoutes,
  // Desktop actions with no Figma frame: a gift link, and paying a request (pasted: no OS link handler on a phone).
  { path: "/m/gift", element: <PhoneAction action="gift" /> },
  { path: "/m/pay", element: <PhoneAction action="pay" /> },
  { path: "/m/scan", element: <ScanQr /> },
  // The menu slides in over Home (PhoneMenu), not as a frame of its own.
  {
    path: "/m/menu",
    element: (
      <>
        <PhoneScreen nodeId={HOME_NODE} links={[]} home chat />
        <PhoneMenu />
      </>
    ),
  },
  ...MOBILE_ROUTES.filter(({ path }) => !path.startsWith("/m/onboarding/") && path !== "/m/menu" && !pageRoutes.some((r) => r.path === path)).map(
    ({ path, nodeId, links }) => ({
      path,
      element: WIRED[path] ? <PhoneAction action={WIRED[path]} /> : <PhoneScreen nodeId={nodeId} links={links} home={HOME_PATHS.has(path)} chat={path === HOME} tokens={path === "/m/home/tokens"} />,
    }),
  ),
  // No wallet yet → onboarding (the gate); wallets but none open this session → unlock.
  { element: <OnboardingGate />, children: [{ path: "*", element: <Navigate to={onboardingPaths.unlock} replace /> }] },
];
