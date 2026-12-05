// @pipeline ui
/**
 * A tilted 3D pie where each slice is as tall as its share: the biggest bucket stands highest and the
 * smallest lowest. Each slice is a real extrusion (top, outside wall and the side walls that face the viewer), drawn back to front.
 * Pure SVG, no library. The legend lists each bucket with its share.
 */
import { endWallVisible, outerWallPath, radialWallPath, shares, sliceDepth, slicePath, startWallVisible } from "../pie";
import type { BucketSpend } from "../periods";
import styles from "./ExpendituresPanel.module.css";

const CX = 110;
const CY = 66;
const RX = 100;
const RY = 50;
const MIN_DEPTH = 8;
const MAX_DEPTH = 46;

/** Mixes a hex colour with black: 0 keeps it, 1 is black. */
function darken(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const c = (shift: number) => Math.round(((n >> shift) & 255) * (1 - amount));
  return `rgb(${c(16)} ${c(8)} ${c(0)})`;
}

export function PieChart3D({ rows, colorOf }: { rows: readonly BucketSpend[]; colorOf: (bucketId: string) => string }) {
  const parts = shares(rows);
  if (parts.length === 0) return null;
  const biggest = Math.max(...parts.map((p) => p.bp));
  let at = 0;
  const arcs = parts.map((p) => {
    const from = at;
    at += p.bp / 10_000;
    const mid = (from + at) / 2;
    return { ...p, from, to: at, depth: sliceDepth(p.bp, biggest, MIN_DEPTH, MAX_DEPTH), nearness: -Math.cos(mid * 2 * Math.PI) };
  });
  // Back to front: the slices at the top of the disc (12 o'clock side) are drawn first.
  const order = [...arcs].sort((a, b) => a.nearness - b.nearness);

  return (
    <div className={styles.pie}>
      <svg viewBox={`0 0 ${CX * 2} ${CY * 2 + MAX_DEPTH}`} role="img" aria-label="Share of spending per bucket, taller slices are bigger" className={styles.pieSvg}>
        {order.map((a) => {
          const color = colorOf(a.bucketId);
          const outer = outerWallPath(CX, CY, RX, RY, a.from, a.to, a.depth);
          return (
            <g key={a.bucketId} transform={`translate(0 ${MAX_DEPTH})`}>
              {startWallVisible(a.from) && <path d={radialWallPath(CX, CY, RX, RY, a.from, a.depth)} fill={darken(color, 0.5)} />}
              {endWallVisible(a.to) && <path d={radialWallPath(CX, CY, RX, RY, a.to, a.depth)} fill={darken(color, 0.5)} />}
              {outer && <path d={outer} fill={darken(color, 0.3)} />}
              <path d={slicePath(CX, CY, RX, RY, a.from, a.to)} transform={`translate(0 ${-a.depth})`} fill={color} stroke="rgb(255 255 255 / 55%)" strokeWidth={1} />
            </g>
          );
        })}
      </svg>
      <ul className={styles.legend}>
        {arcs.map((a) => (
          <li key={a.bucketId}>
            <span className={styles.dot} style={{ background: colorOf(a.bucketId) }} />
            <span className={styles.legendName}>{a.name}</span>
            <span>{(a.bp / 100).toFixed(a.bp % 100 === 0 ? 0 : 1)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
