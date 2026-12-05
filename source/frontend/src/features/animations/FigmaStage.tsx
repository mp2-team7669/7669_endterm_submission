// @pipeline ui
/**
 * Plays a Figma prototype animation compiled by scripts/figma-animations.mjs: the frames' layers drawn from
 * their own vectors, text and fills, moved between frames with the timings and easings of the prototype's
 * "after delay" Smart Animate links. Pure DOM + the Web Animations API; no library.
 *
 * The stage is the Figma frame (e.g. 1728 x 1117) scaled to fit its box; `crop` shows only a part of it.
 * With `prefers-reduced-motion` it shows the first frame and does not move.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { keyframes, matrix, totalMs } from "./timeline";
import type { AnimationData, LayerSpec } from "./types";

interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FigmaStageProps {
  data: AnimationData;
  /** Show only this part of the frame (Figma pixels). Default: the whole frame. */
  crop?: Crop;
  /** Plays while true, pauses at the current moment when false. */
  playing?: boolean;
  /** Playback speed, 1 = the Figma timing. */
  speed?: number;
  /** Play a looping animation only once. */
  once?: boolean;
  /** Called once when the animation ends (non-looping, or `once`). */
  onEnd?: () => void;
  /** Layer names (of the whole animation) to leave out, e.g. captions the app writes itself. */
  hide?: readonly string[];
  /** Replace a TEXT layer's text by layer name. */
  text?: Readonly<Record<string, string>>;
  className?: string;
  style?: CSSProperties;
  /** The name read by screen readers; the picture is otherwise decorative. */
  label?: string;
}

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

function Layer({ spec, data, register, path, hide, text }: { spec: LayerSpec; data: AnimationData; register: (path: string, spec: LayerSpec, el: HTMLElement | null) => void; path: string; hide: ReadonlySet<string>; text?: Readonly<Record<string, string>> }) {
  if (hide.has(spec.n.split("#")[0]!)) return null;
  const s = spec.s[0]!;
  const p = spec.p;
  const style: CSSProperties = {
    position: "absolute",
    left: 0,
    top: 0,
    width: s.w,
    height: s.h,
    transform: matrix(s),
    transformOrigin: "0 0",
    opacity: s.o,
    boxSizing: "border-box",
  };
  if (p.bg) style.background = p.bg;
  if (p.radius) style.borderRadius = p.radius;
  if (p.clip) style.overflow = "hidden";
  if (p.filter) style.filter = p.filter;
  if (p.blend) style.mixBlendMode = p.blend as CSSProperties["mixBlendMode"];
  if (p.stroke) style.boxShadow = `inset 0 0 0 ${p.stroke.w}px ${p.stroke.color}`;
  if (p.image) {
    const url = data.images[p.image.ref];
    if (url) {
      style.backgroundImage = style.background ? `url(${url}), ${style.background}` : `url(${url})`;
      style.backgroundSize = p.image.mode === "FIT" ? "contain" : p.image.mode === "FILL" ? "cover" : "100% 100%";
      style.backgroundRepeat = "no-repeat";
      style.backgroundPosition = "center";
      delete style.background;
    }
  }
  if (p.text !== undefined) {
    const f = p.font!;
    Object.assign(style, {
      color: f.color,
      fontFamily: f.family ? `"${f.family}", "Inter Variable", Inter, system-ui, sans-serif` : undefined,
      fontWeight: f.weight,
      fontSize: f.size,
      fontStyle: f.italic ? "italic" : undefined,
      textAlign: f.align === "justified" ? "justify" : f.align,
      letterSpacing: f.spacing ? `${f.spacing}px` : undefined,
      lineHeight: f.line ? `${f.line}px` : undefined,
      whiteSpace: "pre",
      display: "flex",
      flexDirection: "column",
      justifyContent: f.valign === "center" ? "center" : f.valign === "bottom" ? "flex-end" : "flex-start",
    });
  }
  return (
    <div ref={(el) => register(path, spec, el)} data-layer={spec.n} style={style}>
      {p.paths && (
        <svg width={s.w} height={s.h} viewBox={`0 0 ${s.w} ${s.h}`} style={{ position: "absolute", left: 0, top: 0, overflow: "visible" }} aria-hidden="true">
          {p.paths.map((pa, i) => (
            <path key={i} d={pa.d} fill={pa.fill} fillRule={pa.rule as "evenodd" | "nonzero"} />
          ))}
        </svg>
      )}
      {p.text !== undefined && (text?.[spec.n.split("#")[0]!] ?? p.text)}
      {spec.c?.map((c, i) => (
        <Layer key={`${c.n}${i}`} spec={c} data={data} register={register} path={`${path}/${c.n}${i}`} hide={hide} text={text} />
      ))}
    </div>
  );
}

export function FigmaStage({ data, crop, playing = true, speed = 1, once, onEnd, hide = [], text, className, style, label }: FigmaStageProps) {
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  const layers = useRef(new Map<string, { spec: LayerSpec; el: HTMLElement }>());
  const animations = useRef<Animation[]>([]);
  const view = crop ?? { x: 0, y: 0, w: data.width, h: data.height };
  const hidden = useRef(new Set(hide));
  hidden.current = new Set(hide);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setScale(Math.min(el.clientWidth / view.w, el.clientHeight / view.h));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [view.w, view.h]);

  useEffect(() => {
    const total = totalMs(data);
    animations.current = [];
    if (total === 0 || reducedMotion()) return;
    const finish: Animation[] = [];
    for (const { spec, el } of layers.current.values()) {
      const frames = keyframes(spec, data, total);
      if (!frames) continue;
      const a = el.animate(frames, { duration: total, iterations: data.loop && !once ? Infinity : 1, fill: "both" });
      a.playbackRate = speed;
      animations.current.push(a);
      finish.push(a);
    }
    if ((!data.loop || once) && onEnd) finish[0]?.addEventListener("finish", onEnd, { once: true });
    return () => animations.current.forEach((a) => a.cancel());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => {
    for (const a of animations.current) (playing ? a.play() : a.pause());
  }, [playing, data]);

  const register = (path: string, spec: LayerSpec, el: HTMLElement | null) => {
    if (el) layers.current.set(path, { spec, el });
    else layers.current.delete(path);
  };

  return (
    <div ref={box} className={className} style={{ position: "relative", overflow: "hidden", ...style }} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          width: view.w,
          height: view.h,
          overflow: "hidden",
          transform: `translate(-50%, -50%) scale(${scale})`,
          transformOrigin: "50% 50%",
          visibility: scale > 0 ? "visible" : "hidden",
        }}
      >
        <div style={{ position: "absolute", left: -view.x, top: -view.y, width: data.width, height: data.height, background: data.background ?? undefined }}>
          <Layer spec={data.root} data={data} register={register} path="root" hide={hidden.current} text={text} />
        </div>
      </div>
    </div>
  );
}
