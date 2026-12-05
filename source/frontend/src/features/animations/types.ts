/** What scripts/figma-animations.mjs writes (frontend/src/features/animations/data/<name>.json). */

/** One layer's place in one frame: a CSS matrix(a,b,c,d,tx,ty) relative to its parent, its size and opacity. */
export interface LayerState {
  m: [number, number, number, number, number, number];
  w: number;
  h: number;
  o: number;
}

export interface LayerPaint {
  bg?: string;
  radius?: string;
  stroke?: { w: number; color: string };
  image?: { ref: string; mode: string };
  /** Vector layers: the file's own path data, in the layer's coordinates. */
  paths?: { d: string; fill: string; rule: string }[];
  text?: string;
  font?: { family?: string; weight?: number; size?: number; align: string; valign: string; spacing?: number; line?: number; italic?: boolean; color: string };
  filter?: string;
  blend?: string;
  clip?: boolean;
  mask?: boolean;
}

export interface LayerSpec {
  /** Layer name in Figma ("#n" when its look changes between frames and it became several sprites). */
  n: string;
  t: string;
  p: LayerPaint;
  /** One state when the layer never moves, else one per frame. */
  s: LayerState[];
  c?: LayerSpec[];
}

export interface AnimationData {
  name: string;
  width: number;
  height: number;
  background: string | null;
  /** Per frame: wait `hold` ms, then move to the next frame over `dur` ms with `ease`. */
  steps: { hold: number; dur: number; ease: string; kind: string }[];
  /** The last frame returns to the first. */
  loop: { dur: number; ease: string } | null;
  images: Record<string, string>;
  frames: string[];
  root: LayerSpec;
}
