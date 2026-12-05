import { MotionConfig } from "motion/react";
import { useEffect, useRef, type ReactNode } from "react";
import { useButtonMotion } from "@/components/motion";
import { LlmFallbackDialog } from "@/components/LlmFallbackDialog";
import { WebSearchDialog } from "@/components/WebSearchDialog";
import { GiftJobNotice } from "@/features/gift";
import { EscapeOfferDialog, ensureMaxPrivacyOffOnLaunch, useSettingsStore, ZkJobNotice } from "@/features/settings";
import { PHONE } from "@/lib/phone";
import { useLayoutStore } from "@/store/layoutStore";
import { ErrorBoundary } from "./ErrorBoundary";

/** App-wide providers. Syncs the selected theme (`light` | `dark` | `system`) onto `:root[data-theme]`. */
export function Providers({ children }: { children: ReactNode }) {
  const theme = useSettingsStore((s) => s.theme);
  const maxPrivacy = useLayoutStore((s) => s.maxPrivacy);
  useButtonMotion();

  // A change of mode (and above all Maximum privacy) fades the colours of the whole app instead of snapping.
  const previous = useRef<{ theme: string; maxPrivacy: boolean } | null>(null);
  const slowUntil = useRef(0); // while a Maximum privacy fade is still running, a quick theme change must not shorten it
  useEffect(() => {
    const before = previous.current;
    previous.current = { theme, maxPrivacy };
    if (!before || (before.theme === theme && before.maxPrivacy === maxPrivacy) || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const root = document.documentElement;
    const now = Date.now();
    const slow = before.maxPrivacy !== maxPrivacy || now < slowUntil.current;
    if (before.maxPrivacy !== maxPrivacy) slowUntil.current = now + 2_200;
    root.dataset.fade = slow ? "slow" : "fast";
    const t = window.setTimeout(() => delete root.dataset.fade, slow ? Math.max(slowUntil.current - now, 0) + 200 : 600);
    return () => window.clearTimeout(t);
  }, [theme, maxPrivacy]);

  useEffect(() => {
    void ensureMaxPrivacyOffOnLaunch();
  }, []);

  useEffect(() => () => void delete document.documentElement.dataset.fade, []);

  useEffect(() => {
    const root = document.documentElement;
    const mq = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;

    const apply = () => {
      const resolved = maxPrivacy ? "dark" : theme === "system" ? (mq?.matches ? "dark" : "light") : theme;
      root.dataset.theme = resolved;
      root.dataset.maxPrivacy = maxPrivacy ? "true" : "false";
    };

    apply();
    if (theme === "system" && mq) {
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
  }, [theme, maxPrivacy]);

  return (
    <MotionConfig reducedMotion="user">
      <ErrorBoundary>
        {children}
        <LlmFallbackDialog />
        <WebSearchDialog />
        {/* zkAPI (AI credits): desktop only. */}
        {!PHONE && <EscapeOfferDialog />}
        {!PHONE && <ZkJobNotice />}
        <GiftJobNotice />
      </ErrorBoundary>
    </MotionConfig>
  );
}
