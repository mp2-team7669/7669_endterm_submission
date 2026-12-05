import type { ReactNode } from "react";
import { Link } from "react-router";
import { HOME_PATH } from "@/app/navigation";
import { icons } from "@/lib/images";
import { square } from "@/lib/scale";
import { useSettingsStore } from "@/features/settings/store";
import { NotificationBell } from "@/features/notifications";
import { useLayoutStore } from "@/store/layoutStore";
import { Icon } from "./Icon";
import styles from "./AppHeader.module.css";

interface AppHeaderProps {
  /** Left side after the menu button (e.g. wallet / account breadcrumb). */
  children?: ReactNode;
  /** Whether the side menu is open. The ☰ button moves into the menu while it is. */
  menuOpen: boolean;
  onOpenMenu: () => void;
}

/** Top bar: menu button (opens the side menu), page-specific content, PAWS wordmark (links back to home). */
export function AppHeader({ children, menuOpen, onOpenMenu }: AppHeaderProps) {
  const maxPrivacy = useLayoutStore((state) => state.maxPrivacy);
  const theme = useSettingsStore((s) => s.theme);
  const setSettings = useSettingsStore((s) => s.set);
  // "system" counts as what the computer currently shows; one click picks the opposite explicitly.
  const dark = theme === "dark" || (theme === "system" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  return (
    <header className={styles.header}>
      {!menuOpen && (
        <button type="button" className={styles.menu} aria-label="Open menu" aria-expanded={false} onClick={onOpenMenu}>
          <img src={icons.menu} alt="" width={28} height={28} style={square(28)} draggable={false} />
        </button>
      )}
      <div className={styles.content}>{children}</div>
      <button
        type="button"
        className={styles.themeToggle}
        aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
        title={dark ? "Switch to light mode" : "Switch to dark mode"}
        disabled={maxPrivacy}
        onClick={() => setSettings({ theme: dark ? "light" : "dark" })}
      >
        <Icon name={dark ? "sun" : "moon"} size={18} />
      </button>
      <NotificationBell />
      {maxPrivacy && (
        <span className={styles.privacyBadge} title="Maximum privacy is on">
          <Icon name="lock" size={16} strokeWidth={2} />
          Max privacy
        </span>
      )}
      <Link to={HOME_PATH} className={styles.brand} aria-label="PAWS home">
        PAWS
      </Link>
    </header>
  );
}
