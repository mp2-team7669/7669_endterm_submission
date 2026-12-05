// @pipeline ui
import { Navigate, type RouteObject } from "react-router";
import type { ReactElement } from "react";
import { MobileShell } from "@/mobile/MobileShell";
import { FigmaScreen, type FigmaLink } from "@/mobile/FigmaRender";
import { coreScreen } from "@/mobile/figma/coreScreens";

export type MobileRoute = { path: string; nodeId: string; links: readonly FigmaLink[]; element: ReactElement };

type Box = FigmaLink["box"];
const link = (box: Box, to: string, label: string): FigmaLink => ({ box, to, label });
// Shared hit areas, in frame coordinates (measured from the frozen node trees).
const HEADER_BACK: Box = [16, 68, 44, 44];
const SETUP_BACK: Box = [16, 62, 44, 44];
const BOTTOM_BUTTON: Box = [16, 772, 370, 52];
const back = (to: string) => link(HEADER_BACK, to, "Back");
const setup = (backTo: string, next: string, label: string) => [link(SETUP_BACK, backTo, "Back"), link(BOTTOM_BUTTON, next, label)];
const HOME_LINKS: readonly FigmaLink[] = [
  link([16, 68, 44, 44], "/m/menu", "Menu"),
  link([16, 216, 86.5, 72], "/m/buy", "Buy"),
  link([110.5, 216, 86.5, 72], "/m/swap", "Swap"),
  link([205, 216, 86.5, 72], "/m/send", "Send"),
  link([299.5, 216, 86.5, 72], "/m/receive", "Receive"),
  link([78, 348, 87, 36], "/m/home/mittens", "Mittens"),
  link([165, 348, 84, 36], "/m/home/tokens", "Tokens"),
  link([249, 348, 68, 36], "/m/home/nfts", "NFTs"),
];
const HOME = "/m/home/mittens";

const SCREENS: readonly { path: string; nodeId: string; links: readonly FigmaLink[] }[] = [
  { path: "/m/home/mittens", nodeId: "945:30341", links: HOME_LINKS },
  { path: "/m/home/tokens", nodeId: "945:30342", links: HOME_LINKS },
  { path: "/m/home/nfts", nodeId: "945:30343", links: HOME_LINKS },
  { path: "/m/buy", nodeId: "962:30659", links: [back(HOME)] },
  { path: "/m/swap", nodeId: "962:30934", links: [back(HOME)] },
  { path: "/m/send", nodeId: "962:32876", links: [back(HOME)] },
  { path: "/m/receive", nodeId: "962:31362", links: [back(HOME)] },
  {
    path: "/m/menu",
    nodeId: "962:32324",
    links: [
      link([280, 62, 44, 44], HOME, "Close menu"),
      link([340, 0, 62, 874], HOME, "Close menu"),
      link([16, 689, 308, 48], "/m/settings", "Settings"),
    ],
  },
  { path: "/m/settings", nodeId: "962:32570", links: [back("/m/menu")] },
  { path: "/m/onboarding/permissions", nodeId: "1107:33625", links: [link(BOTTOM_BUTTON, "/m/onboarding/device-password", "Continue")] },
  { path: "/m/onboarding/device-password", nodeId: "1107:33810", links: setup("/m/onboarding/permissions", "/m/onboarding/choose", "Continue") },
  {
    path: "/m/onboarding/choose",
    nodeId: "1107:33950",
    links: [
      ...setup("/m/onboarding/device-password", "/m/onboarding/create/name", "Continue"),
      link([16, 260, 370, 64], "/m/onboarding/create/name", "Create a new wallet"),
      link([16, 340, 370, 64], "/m/onboarding/import/phrase", "Import wallet/account"),
    ],
  },
  { path: "/m/onboarding/create/name", nodeId: "1107:34057", links: setup("/m/onboarding/choose", "/m/onboarding/create/warning", "Continue") },
  { path: "/m/onboarding/create/warning", nodeId: "1107:34112", links: setup("/m/onboarding/create/name", "/m/onboarding/create/phrase", "Show my words") },
  { path: "/m/onboarding/create/phrase", nodeId: "1107:34289", links: setup("/m/onboarding/create/warning", "/m/onboarding/create/pin", "Continue") },
  { path: "/m/onboarding/create/pin", nodeId: "1107:34693", links: setup("/m/onboarding/create/phrase", "/m/onboarding/create/ready", "Continue") },
  { path: "/m/onboarding/create/ready", nodeId: "1107:34883", links: setup("/m/onboarding/create/pin", HOME, "Open my wallet") },
  { path: "/m/onboarding/import/phrase", nodeId: "1107:34989", links: setup("/m/onboarding/choose", "/m/onboarding/import/pin", "Import wallet") },
  { path: "/m/onboarding/import/pin", nodeId: "1107:35252", links: setup("/m/onboarding/import/phrase", "/m/onboarding/import/ready", "Continue") },
  { path: "/m/onboarding/import/ready", nodeId: "1107:35546", links: setup("/m/onboarding/import/pin", HOME, "Open my wallet") },
];

export const MOBILE_ROUTES: readonly MobileRoute[] = SCREENS.map(({ path, nodeId, links }) => ({
  path,
  nodeId,
  links,
  element: <FigmaScreen screen={coreScreen(nodeId)} links={links} />,
}));

/** Desktop preview: each frame inside the preview shell. */
export const mobileRouterRoutes: readonly RouteObject[] = [
  { path: "/m", element: <Navigate to="/m/home/mittens" replace /> },
  ...MOBILE_ROUTES.map((route) => ({
    path: route.path,
    element: <MobileShell>{route.element}</MobileShell>,
  })),
];

