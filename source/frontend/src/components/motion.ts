/**
 * The app's motion: one set of springs and gestures on top of the `motion` library, so hovering, pressing and
 * entering feel the same everywhere. `MotionConfig reducedMotion="user"` (providers.tsx) turns movement off for
 * people who ask their system for less motion.
 */
import { animate, type Transition } from "motion/react";
import { useEffect } from "react";

export { AnimatePresence, motion } from "motion/react";

const spring: Transition = { type: "spring", stiffness: 500, damping: 32 };

/** Hover lifts a little, a press sinks. For buttons, chips and cards. */
export const pressable = { "data-motion": "own", whileHover: { y: -2 }, whileTap: { scale: 0.97, y: 0 }, transition: spring } as const;

/** Hover nudges to the right, a press sinks. For rows in a list or menu. */
export const slidable = { "data-motion": "own", whileHover: { x: 4 }, whileTap: { scale: 0.98 }, transition: spring } as const;

/** Slides up and fades in when it appears. `delay` staggers a list. */
export const enter = (delay = 0) => ({ initial: { opacity: 0, y: 12 }, animate: { opacity: 1, y: 0 }, transition: { duration: 0.28, ease: "easeOut", delay } }) as const;

/**
 * Every other button gets the same hover lift and press sink without being edited one by one: one set of
 * document listeners. Buttons that already use `pressable` / `slidable` (data-motion), disabled ones and ones that
 * place themselves with a CSS transform are left alone.
 */
export function useButtonMotion(): void {
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const target = (e: Event) => {
      const el = (e.target as Element | null)?.closest?.("button, [role='button']");
      if (!(el instanceof HTMLElement) || el.hasAttribute("data-motion") || (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return null;
      return getComputedStyle(el).transform === "none" ? el : null;
    };
    const to = (el: HTMLElement, values: { y: number; scale: number }) => animate(el, values, spring);
    const over = (e: PointerEvent) => {
      const el = target(e);
      if (el && e.pointerType === "mouse") to(el, { y: -1.5, scale: 1 });
    };
    const out = (e: PointerEvent) => {
      const el = target(e);
      if (el && !el.contains(e.relatedTarget as Node | null)) to(el, { y: 0, scale: 1 });
    };
    const down = (e: PointerEvent) => {
      const el = target(e);
      if (el) to(el, { y: 0, scale: 0.96 });
    };
    const up = (e: PointerEvent) => {
      const el = (e.target as Element | null)?.closest?.("button, [role='button']");
      if (el instanceof HTMLElement && !el.hasAttribute("data-motion")) to(el, { y: e.pointerType === "mouse" ? -1.5 : 0, scale: 1 });
    };
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
    return () => {
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
    };
  }, []);
}
