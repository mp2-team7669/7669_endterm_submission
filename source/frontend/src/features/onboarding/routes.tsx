import type { RouteObject } from "react-router";
import { CenteredLayout, OnboardingLayout } from "./layout/OnboardingLayout";
import { Welcome } from "./steps/Welcome";
import { DevicePassword } from "./steps/DevicePassword";
import { ChooseMethod } from "./steps/ChooseMethod";
import { WalletName } from "./steps/WalletName";
import { Hardware } from "./steps/Hardware";
import { Ready } from "./steps/Ready";
import { Unlock } from "./steps/Unlock";
import { PhraseWarning } from "./steps/create/PhraseWarning";
import { ShowPhrase } from "./steps/create/ShowPhrase";
import { VerifyPhrase } from "./steps/create/VerifyPhrase";
import { CreatePin } from "./steps/create/CreatePin";
import { ImportMethod } from "./steps/import/ImportMethod";
import { EnterPhrase } from "./steps/import/EnterPhrase";
import { EnterPrivateKey } from "./steps/import/EnterPrivateKey";
import { ImportPin } from "./steps/import/ImportPin";
import { SettingUp } from "./steps/import/SettingUp";

/** Mounted at /onboarding by app/router.tsx. Paths match flows.ts. */
export const onboardingRoutes: RouteObject[] = [
  { element: <CenteredLayout />, children: [{ index: true, element: <Welcome /> }] },
  {
    element: <OnboardingLayout />,
    children: [
      { path: "password", element: <DevicePassword /> },
      { path: "start", element: <ChooseMethod /> },
      { path: "add", element: <ChooseMethod adding /> },
      {
        path: "create",
        children: [
          { path: "name", element: <WalletName flow="create" /> },
          { path: "warning", element: <PhraseWarning /> },
          { path: "phrase", element: <ShowPhrase /> },
          { path: "verify", element: <VerifyPhrase /> },
          { path: "pin", element: <CreatePin /> },
        ],
      },
      {
        path: "import",
        children: [
          { path: "name", element: <WalletName flow="import" /> },
          { path: "method", element: <ImportMethod /> },
          { path: "phrase", element: <EnterPhrase /> },
          { path: "key", element: <EnterPrivateKey /> },
          { path: "pin", element: <ImportPin /> },
          { path: "setting-up", element: <SettingUp /> },
        ],
      },
      { path: "hardware", element: <Hardware /> },
      { path: "ready", element: <Ready /> },
      { path: "unlock", element: <Unlock /> },
    ],
  },
];
