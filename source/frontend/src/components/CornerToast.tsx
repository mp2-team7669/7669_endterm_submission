import { useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";
import styles from "./CornerToast.module.css";

interface CornerToastProps {
  running: boolean;
  ok?: boolean;
  title: string;
  sub?: string;
  onDismiss: () => void;
}

/** Draggable bottom-right status toast for background jobs (gift setup/funding, AI balance jobs). */
export function CornerToast({ running, ok = false, title, sub, onDismiss }: CornerToastProps) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; origX: number; origY: number } | null>(null);

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, origX: offset.x, origY: offset.y };
    setDragging(true);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    setOffset({ x: d.origX + (e.clientX - d.startX), y: d.origY + (e.clientY - d.startY) });
  }

  function onPointerUp(e: PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
  }

  return createPortal(
    <div
      className={styles.toast}
      role="status"
      aria-live="polite"
      data-dragging={dragging}
      style={offset.x || offset.y ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {running ? (
        <span className={styles.spinner} aria-hidden="true" />
      ) : (
        <Icon name={ok ? "check" : "close"} size={22} strokeWidth={2.4} className={ok ? styles.ok : styles.failed} />
      )}
      <div className={styles.text}>
        <p className={styles.title}>{title}</p>
        {sub && <p className={styles.sub}>{sub}</p>}
      </div>
      {!running && (
        <button type="button" className={styles.close} onClick={onDismiss} aria-label="Close">
          <Icon name="close" size={18} strokeWidth={2.2} />
        </button>
      )}
    </div>,
    document.body,
  );
}
