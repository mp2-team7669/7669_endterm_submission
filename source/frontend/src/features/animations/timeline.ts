import type { AnimationData, LayerSpec, LayerState } from "./types";

export const matrix = (s: LayerState) => `matrix(${s.m.join(",")})`;

/** The keyframes of one layer across the whole timeline. */
export function keyframes(spec: LayerSpec, data: AnimationData, total: number) {
  const states = spec.s.length === 1 ? null : spec.s;
  if (!states) return null;
  const frames: Keyframe[] = [];
  let t = 0;
  const at = (s: LayerState, offset: number, easing: string): Keyframe => ({
    offset: Math.min(1, offset / total),
    transform: matrix(s),
    width: `${s.w}px`,
    height: `${s.h}px`,
    opacity: s.o,
    easing,
  });
  data.steps.forEach((step, i) => {
    const here = states[i] ?? states[states.length - 1]!;
    const next = i + 1 < states.length ? states[i + 1]! : data.loop ? states[0]! : here;
    frames.push(at(here, t, "linear"));
    t += step.hold;
    frames.push(at(here, t, step.ease));
    t += step.dur;
    if (i === data.steps.length - 1) frames.push(at(next, t, "linear"));
  });
  return frames;
}


/** Length of the whole timeline in ms. */
export const totalMs = (data: AnimationData) => data.steps.reduce((t, s) => t + s.hold + s.dur, 0);
