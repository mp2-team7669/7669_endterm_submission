// @pipeline ui
// Phone entry (vite.config.ts swaps it in for Android/iOS builds): onboarding, the wireframe screens and the desktop
// panels, with the agent worker (the chat) in the webview and the embedded Node sidecar behind it. No desktop pages.
import { installLockdown } from "@/lib/lockdown";
import React from "react";
import ReactDOM from "react-dom/client";
import { createHashRouter, RouterProvider } from "react-router";
import { Providers } from "@/app/providers";
import { startAgent } from "@/lib/agentClient";
import { phoneRoutes } from "./device";
import { PhoneTransitions } from "./PhoneTransitions";
import { DEVICE_CROP } from "./FigmaRender";
import "@/styles/tokens.css";
import "@/styles/global.css";
import "./fonts.css";

installLockdown();
// Phone-only styles in shared feature CSS hang off this (`:global(:root[data-phone])`), so desktop never changes.
document.documentElement.dataset.phone = "true";

// The wireframe, less the status bar and home-indicator strip the phone draws itself (402×794), is scaled to the
// screen width inside the safe area; the page scrolls when the screen is shorter, and taller lists scroll inside the frame.
const probe = document.createElement("div");
probe.style.cssText = "position:fixed;visibility:hidden;height:var(--phone-height)";
document.documentElement.append(probe);
// Height left over once the width is fitted (gesture navigation instead of buttons, a taller screen), in frame
// pixels: the Home panels grow by it and the Mittens composer stays on the bottom edge (FigmaRender slackStyle).
const fit = () => {
  const frameHeight = 874 - DEVICE_CROP.top - DEVICE_CROP.bottom;
  const available = probe.offsetHeight || innerHeight;
  // By width only: a short screen (or the keyboard) scrolls the page instead of shrinking it.
  const scale = innerWidth / 402;
  document.documentElement.style.setProperty("--m-scale", String(scale));
  document.documentElement.style.setProperty("--m-slack", `${Math.max(0, Math.floor(available / scale - frameHeight))}px`);
};
fit();
addEventListener("resize", fit);

function render() {
  const root = document.getElementById("root") as HTMLElement;
  const router = createHashRouter([{ element: <PhoneTransitions />, children: phoneRoutes }]);
  // #root is the one scroll box (styles/global.css): every new screen starts at its top, not at the last one's offset.
  router.subscribe(() => root.scrollTo(0, 0));
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      {/* Theme sync and the error boundary, as on desktop. */}
      <Providers>
        <RouterProvider router={router} />
      </Providers>
    </React.StrictMode>,
  );
}

// The agent worker (the chat's harness pipeline) starts before the first screen, as on desktop. A failure is
// logged, not fatal: the wallet screens still load and the chat says it could not start.
startAgent()
  .catch((err) => console.error("Agent failed to start", err))
  .finally(render);
