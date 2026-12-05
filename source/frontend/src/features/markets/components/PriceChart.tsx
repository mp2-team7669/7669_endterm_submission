/**
 * Figma price chart: a line with price labels on the right and dates below; hovering (or the arrow
 * keys) moves a marker with a "21 Nov, 14:00 · $1.0001" tooltip. Drawn in SVG at the element's real
 * size (ResizeObserver), so text never stretches.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { ChartRange, PricePoint } from "../mockData";
import styles from "./PriceChart.module.css";

const PAD = { top: 12, right: 64, bottom: 28, left: 8 };

function tickLabel(t: number, range: ChartRange): string {
  const d = new Date(t);
  if (range === "1H" || range === "1D") return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (range === "1Y" || range === "All") return d.toLocaleDateString("en-GB", { month: "short", year: "numeric" });
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** "21 Nov, 14:00" for short ranges; the year from 1M up, and no time once points are a day apart. */
function tooltipTime(t: number, range: ChartRange): string {
  const d = new Date(t);
  if (range === "1Y" || range === "All") return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  if (range === "1M") return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

interface PriceChartProps {
  points: PricePoint[];
  range: ChartRange;
  formatPrice: (n: number) => string;
  /** Accessible name of the chart, e.g. "USD Coin price over 1W". */
  label: string;
}

export function PriceChart({ points, range, formatPrice, label }: PriceChartProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 600, h: 260 });
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setSize({ w: Math.max(240, e.contentRect.width), h: Math.max(160, e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => setHover(null), [points]);

  const geo = useMemo(() => {
    const prices = points.map((p) => p.price);
    let min = Math.min(...prices);
    let max = Math.max(...prices);
    const pad = (max - min) * 0.12 || max * 0.0002 || 1;
    min -= pad;
    max += pad;
    const iw = size.w - PAD.left - PAD.right;
    const ih = size.h - PAD.top - PAD.bottom;
    const x = (i: number) => PAD.left + (i / Math.max(1, points.length - 1)) * iw;
    const y = (p: number) => PAD.top + (1 - (p - min) / (max - min)) * ih;
    const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.price).toFixed(1)}`).join("");
    const yTicks = Array.from({ length: 4 }, (_, k) => min + ((max - min) * (k + 0.5)) / 4);
    const xTicks = Array.from({ length: 7 }, (_, k) => Math.round((k * (points.length - 1)) / 6));
    return { x, y, d, yTicks, xTicks, iw };
  }, [points, size]);

  function onMove(e: PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const f = (e.clientX - box.left - PAD.left) / geo.iw;
    setHover(Math.max(0, Math.min(points.length - 1, Math.round(f * (points.length - 1)))));
  }

  function onKey(e: KeyboardEvent) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    setHover((h) => Math.max(0, Math.min(points.length - 1, (h ?? points.length - 1) + (e.key === "ArrowLeft" ? -1 : 1))));
  }

  const hp = hover !== null ? points[hover] : undefined;
  const hx = hover !== null ? geo.x(hover) : 0;
  const tipLeft = Math.min(Math.max(hx - 70, 0), size.w - PAD.right - 140);

  return (
    <div ref={ref} className={styles.wrap}>
      <svg
        width={size.w}
        height={size.h}
        role="img"
        aria-label={label}
        tabIndex={0}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
        onKeyDown={onKey}
        onBlur={() => setHover(null)}
        className={styles.svg}
      >
        {geo.yTicks.map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={size.w - PAD.right + 6} y1={geo.y(v)} y2={geo.y(v)} className={styles.grid} />
            <text x={size.w - PAD.right + 10} y={geo.y(v) + 4} className={styles.axis}>
              {formatPrice(v)}
            </text>
          </g>
        ))}
        {geo.xTicks.map((i) => (
          <text key={i} x={geo.x(i)} y={size.h - 6} textAnchor={i === 0 ? "start" : "middle"} className={styles.axis}>
            {points[i] ? tickLabel(points[i].t, range) : ""}
          </text>
        ))}
        <path d={geo.d} className={styles.line} />
        {hp && (
          <g>
            <line x1={hx} x2={hx} y1={PAD.top} y2={size.h - PAD.bottom} className={styles.marker} />
            <circle cx={hx} cy={geo.y(hp.price)} r={4.5} className={styles.dot} />
          </g>
        )}
      </svg>
      {hp && (
        <div className={styles.tip} style={{ left: tipLeft, top: Math.max(0, geo.y(hp.price) - 58) }} role="status">
          <span>{tooltipTime(hp.t, range)}</span>
          <strong>{formatPrice(hp.price)}</strong>
        </div>
      )}
    </div>
  );
}
