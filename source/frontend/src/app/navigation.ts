import { useCallback } from "react";
import { useNavigate } from "react-router";
import type { QuickAction } from "@/features/wallet";
import { useLayoutStore } from "@/store/layoutStore";

/** Where the main (home) screen lives; `/` redirects here. */
export const HOME_PATH = "/home";
export const CONNECTED_APPS_PATH = "/connected-apps";
export const ADDRESS_BOOK_PATH = "/contacts";
export const HISTORY_PATH = "/history";
export const NETWORKS_PATH = "/networks";
export const SCHEDULES_PATH = "/schedules";
export const AI_AGENTS_PATH = "/ai-agents";
export const MARKETS_PATH = "/markets";
export const SIGNINGS_PATH = "/signings";
export const PRIVACY_PATH = "/privacy";
export const MAX_PRIVACY_PATH = "/privacy/max";
export const STEALTH_PATH = "/privacy/stealth";
export const PRIVATE_POOL_PATH = "/privacy/pool";
/** Help: Tutorial, Support & feedback, What's new. */
export const HELP_PATH = "/help";
/** Pay a request (a pasted request code, or one a paws:// link delivered). */
export const PAY_PATH = "/pay";

/** What another screen can ask the home screen to do when it opens it (navigation state). */
export interface HomeNavState {
  /** Open Buy / Swap / Send / Receive / Pay / Gift. */
  action?: QuickAction;
  /** Text typed into the chat composer (not sent). */
  ask?: string;
  /** A payment request a paws:// link delivered; the pay screen checks it before showing anything. */
  payCode?: string;
  /** Send: the recipient address to start with (address book → Send money). */
  sendTo?: string;
}

const QUICK_ACTIONS: readonly QuickAction[] = ["buy", "swap", "send", "receive", "pay", "gift"];

/** Reads untyped router state as HomeNavState, dropping anything else. */
export function readHomeNavState(state: unknown): HomeNavState {
  if (typeof state !== "object" || state === null) return {};
  const action = "action" in state ? QUICK_ACTIONS.find((a) => a === state.action) : undefined;
  const ask = "ask" in state && typeof state.ask === "string" ? state.ask : undefined;
  const payCode = "payCode" in state && typeof state.payCode === "string" ? state.payCode : undefined;
  const sendTo = "sendTo" in state && typeof state.sendTo === "string" ? state.sendTo : undefined;
  return { action, ask, ...(payCode ? { payCode } : {}), ...(sendTo ? { sendTo } : {}) };
}
/** Back from any menu tab: closes the ☰ menu too, so one press lands on the plain home screen. */
export function useBackHome(): () => void {
  const navigate = useNavigate();
  return useCallback(() => {
    useLayoutStore.getState().setMenuOpen(false);
    navigate(HOME_PATH);
  }, [navigate]);
}

/** "Accounts & Wallets": the home screen with the wallet column swapped for the accounts list. */
export const ACCOUNTS_PATH = "/home/accounts";

/**
 * The ☰ side menu, as in the Figma prototype. Only entries with a `path` go anywhere today;
 * the rest are screens that aren't built yet.
 */
/** "How PAWS works": privacy and the app's design, from the Figma page of that name. */
export const HOW_PAWS_WORKS_PATH = "/how-paws-works";
/** Settings → Dev tools (dev builds and shipped test builds, goal 261201-linux-ship): the manual wallet, send and swap page. */
export const DEV_TOOLS_PATH = "/settings/dev-tools";

export interface NavItem {
  label: string;
  path?: string;
}

export interface NavSection {
  title: string;
  items: NavItem[];
}

export const sideMenu: NavSection[] = [
  {
    title: "Wallets",
    items: [{ label: "Accounts & Wallets", path: ACCOUNTS_PATH }, { label: "Connected apps", path: CONNECTED_APPS_PATH }, { label: "Networks", path: NETWORKS_PATH }, { label: "Address book", path: ADDRESS_BOOK_PATH }, { label: "Transaction history", path: HISTORY_PATH }, { label: "Signings", path: SIGNINGS_PATH }],
  },
  // Expenditures lives inside Transaction history (its "Expenditures" button).
  { title: "Finance", items: [{ label: "Markets and news", path: MARKETS_PATH }] },
  { title: "AI agents and control", items: [{ label: "AI agents and payments", path: AI_AGENTS_PATH }, { label: "Scheduled payments", path: SCHEDULES_PATH }] },
  {
    title: "Privacy",
    items: [
      { label: "Max privacy", path: MAX_PRIVACY_PATH },
      { label: "Stealth addresses", path: STEALTH_PATH },
      { label: "Private pool", path: PRIVATE_POOL_PATH },
    ],
  },
  // Security is a section inside Settings ("Security and passwords").
  { title: "Preferences", items: [{ label: "Settings", path: "/settings" }] },
  // Support & feedback and What's new are inside Help.
  { title: "Help", items: [{ label: "Help", path: HELP_PATH }, { label: "How PAWS works", path: HOW_PAWS_WORKS_PATH }] },
];
