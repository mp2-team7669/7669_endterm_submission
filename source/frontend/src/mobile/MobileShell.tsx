// @pipeline ui
import type { ReactNode } from "react";
import { frameSlot, nav, navLink, previewNote, shell } from "./mobileStyles";

const links: readonly { label: string; href: string }[] = [
  { label: "Home", href: "#/m/home/mittens" },
  { label: "Buy", href: "#/m/buy" },
  { label: "Swap", href: "#/m/swap" },
  { label: "Send", href: "#/m/send" },
  { label: "Receive", href: "#/m/receive" },
  { label: "Menu", href: "#/m/menu" },
  { label: "Settings", href: "#/m/settings" },
];

// The frame already contains Figma's status bar and navigation; only the preview chrome is ours.
export function MobileShell({ children }: { children: ReactNode }) {
  return (
    <div style={shell}>
      <nav style={nav} aria-label="Preview screens">
        {links.map((link) => (
          <a key={link.href} href={link.href} style={navLink}>
            {link.label}
          </a>
        ))}
      </nav>
      <div style={frameSlot}>{children}</div>
      <div style={previewNote}>Preview only — no approve or sign action</div>
    </div>
  );
}
