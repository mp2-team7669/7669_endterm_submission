// @pipeline ui
/**
 * The home-screen tour (Figma page "Tutorial 2"): the real home screen dimmed, the part being explained lit up, and
 * a card with Mittens beside it. Mounted once over the main layout; renders nothing while closed.
 *
 * Regions are found by `data-tutorial="<id>"` first, then by the existing aria labels / roles of the home screen, so
 * no other component has to know about the tour. A region that can't be found leaves the card centred.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router";
import { HOME_PATH } from "@/app/navigation";
import { useAppLook } from "@/features/animations";
import { useLayoutStore } from "@/store/layoutStore";
import { autoStartTutorial, STEP_COUNT, useTutorialStore } from "./store";
import { STEPS } from "./steps";
import styles from "./Tutorial.module.css";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const q = (sel: string) => document.querySelector(sel);
const childWith = (parent: Element | null, inner: string) =>
  parent
    ? Array.from(parent.children).find((c) => c.querySelector(inner))
    : undefined;

/** Fallbacks for each region when nobody has tagged it with data-tutorial. */
const FALLBACK: Record<string, () => (Element | null | undefined)[]> = {
  balance: () => [q('[aria-label="Wallet"]')?.firstElementChild],
  assets: () => [
    q('[aria-label="Wallet"] [role="tablist"]'),
    q('[aria-label="Wallet"] [role="tabpanel"]'),
  ],
  "quick-actions": () => [childWith(q('[aria-label="Wallet"]'), "button")],
  "scheduled-payments": () => [
    q('[aria-labelledby="scheduled-payments-title"]'),
  ],
  composer: () => [
    childWith(q('[aria-label="Chat with Mittens"]'), "textarea"),
  ],
  "ai-options": () => [
    q('[aria-label="Choose model"]'),
    q('[aria-label="Run Mittens on"]'),
  ],
  menu: () => [q('nav[aria-label="Main menu"]')],
};

/** One box around everything a region is made of, or null when it isn't on screen. */
function regionBox(id: string): Box | null {
  const tagged = Array.from(
    document.querySelectorAll(`[data-tutorial="${id}"]`),
  );
  const els = (tagged.length ? tagged : (FALLBACK[id]?.() ?? [])).filter(
    (e): e is Element => Boolean(e),
  );
  const rects = els
    .map((e) => e.getBoundingClientRect())
    .filter((r) => r.width > 0 && r.height > 0);
  if (!rects.length) return null;
  const x = Math.min(...rects.map((r) => r.left));
  const y = Math.min(...rects.map((r) => r.top));
  return {
    x,
    y,
    w: Math.max(...rects.map((r) => r.right)) - x,
    h: Math.max(...rects.map((r) => r.bottom)) - y,
  };
}

const PAD = 8;
const GAP = 24;
const MARGIN = 16;
const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(v, Math.max(lo, hi)));

/** Where the card + Mittens go: right of a region on the left half, above one on the right half, else centred. */
function place(
  boxes: Box[],
  w: number,
  h: number,
): { left: number; top: number; flip: boolean } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (!boxes.length)
    return { left: (vw - w) / 2, top: (vh - h) / 2, flip: false };
  const y = Math.min(...boxes.map((b) => b.y));
  const right = Math.max(...boxes.map((b) => b.x + b.w));
  if (right < vw / 2)
    return {
      left: clamp(right + GAP, MARGIN, vw - w - MARGIN),
      top: clamp(y, MARGIN, vh - h - MARGIN),
      flip: false,
    };
  return {
    left: clamp(right - w, MARGIN, vw - w - MARGIN),
    top: clamp(y - h - GAP, MARGIN, vh - h - MARGIN),
    flip: true,
  };
}

export function Tutorial() {
  const step = useTutorialStore((s) => s.step);
  const { next, back, close } = useTutorialStore.getState();
  const { pathname } = useLocation();
  const onHome = pathname === HOME_PATH;

  // A new wallet's first homepage: start once the opening animation has gone.
  useEffect(() => {
    if (!onHome) return;
    const timer = window.setInterval(() => {
      if (q('[aria-label="Opening your wallet"]')) return;
      window.clearInterval(timer);
      autoStartTutorial();
    }, 400);
    return () => window.clearInterval(timer);
  }, [onHome]);

  // The menu steps open the side menu; it closes again when the tour leaves them (only if the tour opened it).
  const openedMenu = useRef(false);
  const wantsMenu = step !== null && Boolean(STEPS[step]?.menu);
  useEffect(() => {
    const { menuOpen, setMenuOpen } = useLayoutStore.getState();
    if (wantsMenu && !menuOpen) {
      setMenuOpen(true);
      openedMenu.current = true;
    } else if (!wantsMenu && openedMenu.current) {
      setMenuOpen(false);
      openedMenu.current = false;
    }
  }, [wantsMenu]);

  useEffect(() => {
    if (step === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      else if (e.key === "ArrowRight") next();
      else if (e.key === "ArrowLeft") back();
      // Enter on a focused button is that button's click.
      else if (
        e.key === "Enter" &&
        !(document.activeElement instanceof HTMLButtonElement)
      )
        next();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, next, back, close]);

  if (step === null) return null;
  const s = STEPS[step];
  if (!s) return null;
  return createPortal(
    <TourStep index={step} onNext={next} onBack={back} onSkip={close} />,
    document.body,
  );
}

function TourStep({
  index,
  onNext,
  onBack,
  onSkip,
}: {
  index: number;
  onNext: () => void;
  onBack: () => void;
  onSkip: () => void;
}) {
  const s = STEPS[index]!;
  const { maxPrivacy } = useAppLook();
  const group = useRef<HTMLDivElement>(null);
  const nextBtn = useRef<HTMLButtonElement>(null);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [pos, setPos] = useState<{
    left: number;
    top: number;
    flip: boolean;
  } | null>(null);

  useEffect(() => nextBtn.current?.focus(), [index]);

  // Follow the regions every frame while open: the menu slides in and the page reflows under the tour.
  useLayoutEffect(() => {
    let raf = 0;
    let last = "";
    const tick = () => {
      const found = s.targets
        .map(regionBox)
        .filter((b): b is Box => b !== null);
      const g = group.current;
      const p = g ? place(found, g.offsetWidth, g.offsetHeight) : null;
      const key = JSON.stringify([found, p]);
      if (key !== last) {
        last = key;
        setBoxes(found);
        setPos(p);
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [s]);

  const art = maxPrivacy ? 6 : s.art;
  return (
    <div
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="tutorial-title"
    >
      <svg className={styles.dim} width="100%" height="100%" aria-hidden="true">
        <defs>
          <mask id="tutorial-holes">
            <rect width="100%" height="100%" fill="white" />
            {boxes.map((b, i) => (
              <rect
                key={i}
                className={styles.hole}
                rx={12}
                style={{
                  x: b.x - PAD,
                  y: b.y - PAD,
                  width: b.w + 2 * PAD,
                  height: b.h + 2 * PAD,
                }}
                fill="black"
              />
            ))}
          </mask>
        </defs>
        <rect
          width="100%"
          height="100%"
          mask="url(#tutorial-holes)"
          className={styles.shade}
        />
      </svg>
      {boxes.map((b, i) => (
        <div
          key={i}
          className={styles.ring}
          style={{
            left: b.x - PAD,
            top: b.y - PAD,
            width: b.w + 2 * PAD,
            height: b.h + 2 * PAD,
          }}
        />
      ))}
      <div
        ref={group}
        className={styles.group}
        data-flip={pos?.flip ?? false}
        style={
          pos ? { left: pos.left, top: pos.top } : { visibility: "hidden" }
        }
      >
        <section key={index} className={styles.card} data-intro={index === 0}>
          <p className={styles.count}>
            Step {index + 1} of {STEP_COUNT}
          </p>
          <h2 id="tutorial-title" className={styles.title}>
            {s.title}
          </h2>
          {s.body && <p className={styles.body}>{s.body}</p>}
          {s.points && (
            <dl className={styles.points}>
              {s.points.map((p) => (
                <div key={p.title}>
                  <dt>{p.title}</dt>
                  <dd>{p.text}</dd>
                </div>
              ))}
            </dl>
          )}
          {s.safety && (
            <p className={styles.safety}>
              <span aria-hidden="true">🔒</span> {s.safety}
            </p>
          )}
          {s.outro && <p className={styles.outro}>{s.outro}</p>}
          <div className={styles.progress} aria-hidden="true">
            {STEPS.map((_, i) => (
              <span key={i} data-on={i === index} data-done={i < index} />
            ))}
          </div>
          <div className={styles.actions}>
            {s.skip && (
              <button type="button" className={styles.skip} onClick={onSkip}>
                Skip tour
              </button>
            )}
            <span className={styles.spacer} />
            {s.back && (
              <button type="button" className={styles.back} onClick={onBack}>
                Back
              </button>
            )}
            <button
              ref={nextBtn}
              type="button"
              className={styles.next}
              onClick={onNext}
            >
              {s.next}
              {index < STEP_COUNT - 1 && <span aria-hidden="true"> →</span>}
            </button>
          </div>
        </section>
        <img
          key={`m${index}`}
          className={styles.mittens}
          data-still={maxPrivacy}
          src={`/animations/tutorial/step-${art}.png`}
          alt=""
          draggable={false}
        />
      </div>
    </div>
  );
}
