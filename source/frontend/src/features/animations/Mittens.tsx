// @pipeline ui
/**
 * Mittens' Figma animations (compiled in ./data) ready to drop into a screen: the loading chest, the paw loader,
 * the listening and curious reactions, and the two full-screen moments (the inactivity lock and the switch to
 * Maximum privacy). Each is a FigmaStage; with reduced motion they show their first frame and stand still.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { FigmaStage } from "./FigmaStage";
import curious from "./data/curious.json";
import curiousDark from "./data/curious-dark.json";
import inactivityLock from "./data/inactivity-lock.json";
import inactivityLockDark from "./data/inactivity-lock-dark.json";
import listening from "./data/listening.json";
import listeningDark from "./data/listening-dark.json";
import loading from "./data/loading.json";
import loadingDark from "./data/loading-dark.json";
import maxPrivacySpy from "./data/max-privacy-2.json";
import pawLoader from "./data/paw-loader-v2.json";
import pawLoaderDark from "./data/paw-loader-dark.json";
import type { AnimationData } from "./types";

const data = (d: unknown) => d as AnimationData;

const small = (size: number): CSSProperties => ({ width: size, height: size, flex: "none" });

/** The app's look right now: the dark theme, and Maximum privacy (which has its own Mittens and no animations). */
export function useAppLook(): { dark: boolean; maxPrivacy: boolean } {
  const read = () => {
    if (typeof document === "undefined") return { dark: false, maxPrivacy: false };
    const root = document.documentElement;
    return { dark: root.dataset.theme === "dark" || root.dataset.maxPrivacy === "true", maxPrivacy: root.dataset.maxPrivacy === "true" };
  };
  const [look, setLook] = useState(read);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const watch = new MutationObserver(() => {
      const next = read();
      setLook((l) => (l.dark === next.dark && l.maxPrivacy === next.maxPrivacy ? l : next));
    });
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-max-privacy"] });
    return () => watch.disconnect();
  }, []);
  return look;
}

/** The animation for the chat screen's big Mittens while you speak or type, in the current theme. */
export const moodData = (mood: "listening" | "curious", dark: boolean) => data(mood === "listening" ? (dark ? listeningDark : listening) : dark ? curiousDark : curious);

/** Fades its child in when it appears, so animations don't pop. */
export function FadeIn({ children, ms = 350, style }: { children: ReactNode; ms?: number; style?: CSSProperties }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    el.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms, easing: "ease-out" });
  }, [ms]);
  return (
    <div ref={el} style={style}>
      {children}
    </div>
  );
}

/** The three-toe paw loader ("Mittens is thinking"). */
export function PawLoader({ size = 28 }: { size?: number }) {
  const { dark } = useAppLook();
  return <FigmaStage data={data(dark ? pawLoaderDark : pawLoader)} style={small(size)} />;
}

const FULL: CSSProperties = { position: "fixed", inset: 0, zIndex: 10_000, display: "grid" };

/** The opening chest (`speed` squeezes the whole sequence into less time), full screen, with its changing status line ("Checking the locks…"). Shown while `open`. */
export function LoadingOverlay({ open, speed = 1 }: { open: boolean; speed?: number }) {
  const { dark } = useAppLook();
  if (!open) return null;
  const clip = data(dark ? loadingDark : loading);
  return createPortal(
    <FadeIn style={{ ...FULL, background: clip.background ?? "#fff8f0" }}>
      <div role="status" aria-label="Opening your wallet" style={{ display: "grid", width: "100%", height: "100%" }}>
        <FigmaStage data={clip} speed={speed} style={{ width: "100%", height: "100%" }} />
      </div>
    </FadeIn>,
    document.body,
  );
}

/** The inactivity lock: Mittens says bye and dozes off, the wallet is already locked. Click, a key or the button wakes it. */
export function LockOverlay({ onWake }: { onWake: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const { dark } = useAppLook();
  const clip = data(dark ? inactivityLockDark : inactivityLock);
  useEffect(() => button.current?.focus(), []);
  return createPortal(
    <div style={{ ...FULL, background: clip.background ?? "#fff8f0" }} role="alertdialog" aria-modal="true" aria-label="Your wallet is locked">
      <FigmaStage data={clip} hide={["Sound note"]} style={{ width: "100%", height: "100%" }} />
      <button
        ref={button}
        type="button"
        onClick={onWake}
        style={{ position: "absolute", left: "50%", bottom: "8%", transform: "translateX(-50%)", padding: "12px 28px", border: 0, borderRadius: 999, background: "var(--color-primary, #4a3f8d)", color: "var(--color-primary-text, #fff)", font: "inherit", fontWeight: 600, fontSize: 16, cursor: "pointer" }}
      >
        Enter your password
      </button>
    </div>,
    document.body,
  );
}

/** The spy Mittens clip (Figma "Max 2-5"), played once in the chat when Maximum privacy switches on. */
export const maxPrivacyClip = data(maxPrivacySpy);
