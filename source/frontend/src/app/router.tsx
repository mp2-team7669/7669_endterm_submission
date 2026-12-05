import { createHashRouter, Navigate } from "react-router";
import HomePage from "@/pages/HomePage";
import ConnectedAppsPage from "@/pages/ConnectedAppsPage";
import WalletPage from "@/pages/WalletPage";
import SchedulesPage from "@/pages/SchedulesPage";
import PermissionsPage from "@/pages/PermissionsPage";
import ContactsPage from "@/pages/ContactsPage";
import SettingsPage from "@/pages/SettingsPage";
import PrivacyPage from "@/pages/PrivacyPage";
import StealthAddressesPage from "@/pages/StealthAddressesPage";
import PrivatePoolPage from "@/pages/PrivatePoolPage";
import MaxPrivacyPage from "@/pages/MaxPrivacyPage";
import HelpPage from "@/pages/HelpPage";
import HowPawsWorksPage from "@/pages/HowPawsWorksPage";
import AnimationsPreviewPage from "@/pages/AnimationsPreviewPage";
import TransactionHistoryPage from "@/pages/TransactionHistoryPage";
import NetworksPage from "@/pages/NetworksPage";
import MarketsPage from "@/pages/MarketsPage";
import SigningsPage from "@/pages/SigningsPage";
import { ACCOUNTS_PATH, ADDRESS_BOOK_PATH, AI_AGENTS_PATH, CONNECTED_APPS_PATH, DEV_TOOLS_PATH, HELP_PATH, HISTORY_PATH, HOME_PATH, HOW_PAWS_WORKS_PATH, MAX_PRIVACY_PATH, NETWORKS_PATH, PAY_PATH, PRIVACY_PATH, PRIVATE_POOL_PATH, SCHEDULES_PATH, MARKETS_PATH, SIGNINGS_PATH, STEALTH_PATH } from "@/app/navigation";
import { AiAgentsPage } from "@/pages/AiAgentsPage";
import DevToolsPage from "@/pages/DevToolsPage";
import { DEV_TOOLS } from "@/lib/devSteps";
import { mobileRouterRoutes } from "@/app/mobileRoutes";
import { OnboardingGate, onboardingRoutes } from "@/features/onboarding";

// Hash routes (#/wallet) because the packaged app loads from a custom protocol, not a web server.
export const router = createHashRouter([
  ...mobileRouterRoutes,
  { path: "/onboarding", children: onboardingRoutes },
  {
    // First run (no wallets yet) is sent to /onboarding.
    element: <OnboardingGate />,
    children: [
      // No wallet open: the home screen sends you to unlock (or onboarding when there are no wallets).
      { path: "/", element: <Navigate to={HOME_PATH} replace /> },
      { path: HOME_PATH, element: <HomePage /> }, // designed main screen (UI only, mock data)
      { path: ACCOUNTS_PATH, element: <HomePage view="accounts" /> }, // side menu → Accounts & Wallets (UI only)
      { path: PAY_PATH, element: <HomePage /> }, // Pay a request (pasted, or from a paws:// link)
      { path: CONNECTED_APPS_PATH, element: <ConnectedAppsPage /> }, // side menu → Connected apps (UI only)
      { path: NETWORKS_PATH, element: <NetworksPage /> }, // side menu → Networks (UI only; Sepolia active)
      { path: MARKETS_PATH, element: <MarketsPage /> }, // side menu → Markets and news (UI only, mock data)
      { path: `${MARKETS_PATH}/:symbol`, element: <MarketsPage /> }, // a token's page
      { path: "/wallet", element: <WalletPage /> },
      { path: AI_AGENTS_PATH, element: <AiAgentsPage /> },
      { path: SCHEDULES_PATH, element: <SchedulesPage /> }, // side menu → Scheduled payments (UI only)
      { path: "/permissions", element: <PermissionsPage /> },
      { path: ADDRESS_BOOK_PATH, element: <ContactsPage /> }, // side menu → Address book (UI only)
      { path: HISTORY_PATH, element: <TransactionHistoryPage /> }, // side menu → Transaction history (its Expenditures view inside)
      { path: SIGNINGS_PATH, element: <SigningsPage /> }, // side menu → Signings (sign a text or document)
      { path: PRIVACY_PATH, element: <PrivacyPage /> },
      { path: MAX_PRIVACY_PATH, element: <MaxPrivacyPage /> },
      { path: STEALTH_PATH, element: <StealthAddressesPage /> },
      { path: PRIVATE_POOL_PATH, element: <PrivatePoolPage /> },
      { path: "/settings", element: <SettingsPage /> },
      { path: HELP_PATH, element: <HelpPage /> }, // side menu → Help: Tutorial, Support & feedback, What's new
      { path: HOW_PAWS_WORKS_PATH, element: <HowPawsWorksPage /> }, // side menu → Help → How PAWS works
      // Settings → Dev tools: manual wallet, send and swap tools (no LLM). Dev builds and shipped test builds only.
      ...(DEV_TOOLS ? [{ path: DEV_TOOLS_PATH, element: <DevToolsPage /> }] : []),
      ...(import.meta.env.DEV ? [{ path: "/dev/animations", element: <AnimationsPreviewPage /> }] : []),
    ],
  },
]);
