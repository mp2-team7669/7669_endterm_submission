import { useEffect, useState } from "react";
import { Navigate, Outlet } from "react-router";
import { firstRunStatus } from "./api";
import { paths } from "./flows";

/**
 * Wraps the app's own routes. First run (desktop app, no wallets yet) goes to onboarding.
 * The browser preview and any status error fall through to the app, so nobody gets locked out.
 */
export function OnboardingGate() {
  const [state, setState] = useState<"checking" | "onboard" | "ok">("checking");

  useEffect(() => {
    let active = true;
    firstRunStatus()
      .then((s) => active && setState(s.desktop && s.wallets.length === 0 ? "onboard" : "ok"))
      .catch(() => active && setState("ok"));
    return () => {
      active = false;
    };
  }, []);

  if (state === "checking") return null;
  if (state === "onboard") return <Navigate to={paths.welcome} replace />;
  return <Outlet />;
}
