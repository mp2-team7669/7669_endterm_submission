/**
 * Geometry for the 3D pie: shares in basis points and the path of one slice on a tilted (elliptical) disc.
 * Pure, so it is tested without a screen.
 */
import type { BucketSpend } from "./periods";

export interface Share {
  bucketId: string;
  name: string;
  /** Basis points (1/100 %), rounded down; the last slice takes the rounding rest so they add up to 10 000. */
  bp: number;
}

export function shares(rows: readonly BucketSpend[]): Share[] {
  const total = rows.reduce((s, r) => s + r.wei, 0n);
  if (total === 0n) return [];
  let used = 0;
  return rows.map((r, i) => {
    const bp = i === rows.length - 1 ? 10_000 - used : Number((r.wei * 10_000n) / total);
    used += bp;
    return { bucketId: r.bucketId, name: r.name, bp };
  });
}

/** How tall a slice stands: its share of the biggest slice, between `min` and `max`. The biggest is `max`. */
export function sliceDepth(bp: number, biggest: number, min: number, max: number): number {
  return biggest <= 0 ? min : min + ((max - min) * bp) / biggest;
}

/** One slice of an ellipse (centre cx,cy, radii rx,ry) from `from` to `to` turns (0 = 12 o'clock, clockwise). */
export function slicePath(cx: number, cy: number, rx: number, ry: number, from: number, to: number): string {
  const point = (t: number) => {
    const a = t * 2 * Math.PI - Math.PI / 2;
    return `${(cx + rx * Math.cos(a)).toFixed(2)} ${(cy + ry * Math.sin(a)).toFixed(2)}`;
  };
  if (to - from >= 0.9999) {
    // A full disc can't be one arc: two half arcs.
    return `M ${cx - rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx + rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx - rx} ${cy} Z`;
  }
  const large = to - from > 0.5 ? 1 : 0;
  return `M ${cx} ${cy} L ${point(from)} A ${rx} ${ry} 0 ${large} 1 ${point(to)} Z`;
}

const TAU = 2 * Math.PI;
const pointOn = (cx: number, cy: number, rx: number, ry: number, t: number) => {
  const a = t * TAU - Math.PI / 2;
  return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)] as const;
};
const fmt = (p: readonly [number, number], lift = 0) => `${p[0].toFixed(2)} ${(p[1] - lift).toFixed(2)}`;

/**
 * The curved outside wall of a slice, `height` tall, only the part the viewer sees (the near half of the
 * disc, 3 to 9 o'clock through 6). Null when the whole slice is on the far half.
 */
export function outerWallPath(cx: number, cy: number, rx: number, ry: number, from: number, to: number, height: number): string | null {
  const a = Math.max(from, 0.25);
  const b = Math.min(to, 0.75);
  if (b - a <= 1e-6) return null;
  const large = b - a > 0.5 ? 1 : 0;
  const [pa, pb] = [pointOn(cx, cy, rx, ry, a), pointOn(cx, cy, rx, ry, b)];
  return `M ${fmt(pa, height)} A ${rx} ${ry} 0 ${large} 1 ${fmt(pb, height)} L ${fmt(pb)} A ${rx} ${ry} 0 ${large} 0 ${fmt(pa)} Z`;
}

/** A flat side wall along one radius of a slice, `height` tall. */
export function radialWallPath(cx: number, cy: number, rx: number, ry: number, t: number, height: number): string {
  const rim = pointOn(cx, cy, rx, ry, t);
  return `M ${cx} ${cy} L ${fmt(rim)} L ${fmt(rim, height)} L ${cx} ${cy - height} Z`;
}

/** Whether the side wall at the slice's start or end edge faces the viewer (the near side of the disc). */
export const startWallVisible = (from: number) => Math.sin(from * TAU) < -1e-9;
export const endWallVisible = (to: number) => Math.sin(to * TAU) > 1e-9;
