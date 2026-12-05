// First: the webview behaves like a desktop app, not a browser tab (shortcuts, menus, drops, links).
import { installLockdown } from "@/lib/lockdown";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
// Bundled with the app (no font CDN, which the CSP would block anyway).
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles/tokens.css";
import { startAgent } from "@/lib/agentClient";
import { router } from "@/app/router";
import { PAY_PATH } from "@/app/navigation";
import { startPaymentLinks } from "@/features/actions";
import "@/styles/global.css";

installLockdown();

function render() {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

// Open the UI and payment-link listener immediately so a paws:// link that launched the app opens /pay straight away;
// the chat agent starts in parallel in the background.
render();
startPaymentLinks((code) => void router.navigate(PAY_PATH, { state: { payCode: code } }));
startAgent().catch((err) => console.error("Agent failed to start", err));
