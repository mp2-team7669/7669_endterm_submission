import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

export const SPLIT_MIN = 25;
export const SPLIT_MAX = 70;
const KEY = "paws.mittensSplit";
const STEP = 2;

const clamp = (n: number) => Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, n));

function read(fallback: number): number {
  try {
    const n = Number(localStorage.getItem(KEY));
    if (n) return clamp(n);
  } catch {
    // ignore storage errors
  }
  return fallback;
}

/** Width (percent of the page's columns) of the Mittens column, dragged or moved with the arrow keys; remembered. */
export function useSplit(fallback: number, area: RefObject<HTMLElement | null>) {
  const [pct, setPct] = useState(() => read(fallback));
  const dragging = useRef(false);

  const commit = useCallback((n: number) => {
    const v = clamp(n);
    setPct(v);
    try {
      localStorage.setItem(KEY, String(v));
    } catch {
      // ignore storage errors
    }
  }, []);

  const handle = {
    role: "separator" as const,
    "aria-orientation": "vertical" as const,
    "aria-label": "Resize Mittens",
    "aria-valuemin": SPLIT_MIN,
    "aria-valuemax": SPLIT_MAX,
    "aria-valuenow": Math.round(pct),
    tabIndex: 0,
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      dragging.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
      const box = area.current?.getBoundingClientRect();
      if (!dragging.current || !box || box.width === 0) return;
      commit(((box.right - e.clientX) / box.width) * 100);
    },
    onPointerUp: () => {
      dragging.current = false;
    },
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "ArrowLeft") commit(pct + STEP);
      else if (e.key === "ArrowRight") commit(pct - STEP);
      else return;
      e.preventDefault();
    },
  };
  return { pct, handle };
}
