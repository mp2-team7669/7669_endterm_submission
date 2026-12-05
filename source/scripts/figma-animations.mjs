#!/usr/bin/env node
/**
 * Compiles a Figma prototype animation (a chain of frames joined by "after delay" + Smart Animate
 * interactions, the "Animations" canvas of the PS file) into a timeline the app plays
 * (frontend/src/features/animations/FigmaStage.tsx).
 *
 *   node scripts/figma-animations.mjs <name> <firstFrameId> [--file <key>] [--canvas <id>] [--cache <json>] [--parent <id>]
 *
 * Reads the Figma token from %USERPROFILE%\.figma-token (or ~/.figma-token): never from an argument or the
 * environment, so it can't land in a shell history. The token is only sent to api.figma.com.
 *
 * Output: frontend/src/features/animations/data/<name>.json, and the images the frames use in
 * frontend/public/animations/<name>/.
 *
 * Layers are matched between frames by name (and the n-th sibling of that name), as Smart Animate does. A layer
 * moves with its position, size, rotation and opacity; a leaf layer whose look changes (a text, a pose) becomes
 * one sprite per look that cross-fades. Everything is drawn from the file's own vector paths, text and fills.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const [name, firstId] = args;
if (!name || !firstId) {
  console.error("usage: node scripts/figma-animations.mjs <name> <firstFrameId> [--file key] [--canvas id] [--cache json]");
  process.exit(1);
}
const FILE = flag("file", "CA6XCpaVPF2FI0sZXZ3aMY");
const CANVAS = flag("canvas", "1948:36595");
const CACHE = flag("cache", null);
// --parent <id>: take the frames from this node's children instead of the canvas (a component set's variants)

function token() {
  for (const dir of [process.env.USERPROFILE, homedir()]) {
    if (!dir) continue;
    try {
      const t = readFileSync(join(dir, ".figma-token"), "utf8").trim();
      if (t) return t;
    } catch {
      // no token file in this folder; try the next one
    }
  }
  throw new Error("Save your Figma token to ~/.figma-token (never pass it as an argument).");
}

async function api(path) {
  const res = await fetch(`https://api.figma.com/v1${path}`, { headers: { "X-Figma-Token": token() } });
  if (!res.ok) throw new Error(`Figma ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// ------------------------------------------------------------------ the frame chain

const canvasJson = CACHE
  ? JSON.parse(readFileSync(CACHE, "utf8"))
  : await api(`/files/${FILE}/nodes?ids=${encodeURIComponent(CANVAS)}&geometry=paths&depth=30`);
const canvas = Object.values(canvasJson.nodes)[0].document;
const PARENT = flag("parent", null);
const find = (n, id) => (n.id === id ? n : (n.children ?? []).reduce((r, c) => r ?? find(c, id), null));
const holder = PARENT ? find(canvas, PARENT) : canvas;
if (!holder) throw new Error(`No node ${PARENT} on the canvas`);
const frames = new Map(holder.children.map((c) => [c.id, c]));

const EASINGS = {
  LINEAR: "linear",
  EASE_IN: "cubic-bezier(0.42, 0, 1, 1)",
  EASE_OUT: "cubic-bezier(0, 0, 0.58, 1)",
  EASE_IN_AND_OUT: "cubic-bezier(0.42, 0, 0.58, 1)",
  EASE_IN_BACK: "cubic-bezier(0.6, -0.28, 0.735, 0.045)",
  EASE_OUT_BACK: "cubic-bezier(0.34, 1.56, 0.64, 1)",
  EASE_IN_AND_OUT_BACK: "cubic-bezier(0.68, -0.6, 0.32, 1.6)",
  BOUNCY: "cubic-bezier(0.34, 1.56, 0.64, 1)",
  GENTLE: "cubic-bezier(0.45, 0.05, 0.55, 0.95)",
  QUICK: "cubic-bezier(0.2, 0, 0, 1)",
  SLOW: "cubic-bezier(0.4, 0, 0.6, 1)",
};

/** The frames in play order, with the wait before and the length and easing of the move to the next one. */
function chain(first) {
  const out = [];
  const seen = new Set();
  let id = first;
  while (id && !seen.has(id)) {
    seen.add(id);
    const frame = frames.get(id);
    if (!frame) throw new Error(`No frame ${id} on the canvas`);
    const entry = { frame, hold: 0, dur: 0, ease: "linear", kind: "none", to: null };
    id = null;
    for (const it of frame.interactions ?? []) {
      if (it.trigger?.type !== "AFTER_TIMEOUT") continue;
      for (const a of it.actions ?? []) {
        if (a.type !== "NODE" || !frames.has(a.destinationId)) continue; // NAVIGATE between frames, CHANGE_TO between variants
        entry.hold = Math.round((it.trigger.timeout ?? 0) * 1000);
        entry.dur = Math.round((a.transition?.duration ?? 0) * 1000);
        const e = a.transition?.easing;
        entry.ease = e?.type === "CUSTOM_CUBIC_BEZIER" && e.easingFunctionCubicBezier ? `cubic-bezier(${["x1", "y1", "x2", "y2"].map((k) => e.easingFunctionCubicBezier[k]).join(", ")})` : (EASINGS[e?.type] ?? "linear");
        entry.kind = a.transition?.type ?? "SMART_ANIMATE";
        entry.to = a.destinationId;
        id = a.destinationId;
      }
    }
    out.push(entry);
  }
  return out;
}

const steps = chain(firstId);
const loop = Boolean(steps[steps.length - 1]?.to && steps[steps.length - 1].to === firstId);
if (loop) steps[steps.length - 1].to = null; // the last move returns to frame 0: handled as the loop
const last = steps[steps.length - 1];
const loopBack = loop ? { dur: last.dur, ease: last.ease } : null;
const frameNodes = steps.map((s) => s.frame);
const N = frameNodes.length;

// ------------------------------------------------------------------ merging the frames into one tree

const num = (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : d);
const css = (c, opacity = 1) => (c ? `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${num((c.a ?? 1) * opacity, 1)})` : "transparent");
const imageRefs = new Set();

function gradient(paint, w, h) {
  const h0 = paint.gradientHandlePositions;
  const stops = (paint.gradientStops ?? []).map((s) => `${css(s.color, paint.opacity ?? 1)} ${num(s.position * 100)}%`).join(", ");
  if (!h0 || h0.length < 2) return null;
  if (paint.type === "GRADIENT_RADIAL" || paint.type === "GRADIENT_DIAMOND" || paint.type === "GRADIENT_ANGULAR") {
    const [c, a, b] = h0;
    const rx = Math.hypot((a.x - c.x) * w, (a.y - c.y) * h);
    const ry = Math.hypot((b.x - c.x) * w, (b.y - c.y) * h);
    return `radial-gradient(ellipse ${num(rx)}px ${num(ry)}px at ${num(c.x * w)}px ${num(c.y * h)}px, ${stops})`;
  }
  const [a, b] = h0;
  const angle = (Math.atan2((b.y - a.y) * h, (b.x - a.x) * w) * 180) / Math.PI + 90;
  return `linear-gradient(${num(angle)}deg, ${stops})`;
}

const BLEND = { MULTIPLY: "multiply", SCREEN: "screen", OVERLAY: "overlay", LIGHTEN: "lighten", DARKEN: "darken", COLOR_DODGE: "color-dodge", COLOR_BURN: "color-burn", SOFT_LIGHT: "soft-light", HARD_LIGHT: "hard-light", DIFFERENCE: "difference", EXCLUSION: "exclusion", HUE: "hue", SATURATION: "saturation", COLOR: "color", LUMINOSITY: "luminosity" };

/** What a node looks like by itself, children aside: CSS for boxes, paths for vectors, text for text. */
function paintOf(node) {
  const w = node.size?.x ?? node.absoluteBoundingBox?.width ?? 0;
  const h = node.size?.y ?? node.absoluteBoundingBox?.height ?? 0;
  const p = {};
  const fills = (node.fills ?? []).filter((f) => f.visible !== false);
  const vector = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "REGULAR_POLYGON"].includes(node.type);
  if (vector) {
    const paths = [];
    for (const g of node.fillGeometry ?? []) {
      const f = fills.find((x) => x.type === "SOLID") ?? fills[0];
      if (f) paths.push({ d: g.path, fill: f.type === "SOLID" ? css(f.color, f.opacity ?? 1) : (f.gradientStops?.[0] ? css(f.gradientStops[0].color, f.opacity ?? 1) : "transparent"), rule: g.windingRule === "EVENODD" ? "evenodd" : "nonzero" });
    }
    const stroke = (node.strokes ?? []).find((s) => s.visible !== false && s.type === "SOLID");
    if (stroke) for (const g of node.strokeGeometry ?? []) paths.push({ d: g.path, fill: css(stroke.color, stroke.opacity ?? 1), rule: "nonzero" });
    if (paths.length) p.paths = paths;
  } else if (node.type === "TEXT") {
    const st = node.style ?? {};
    const f = fills.find((x) => x.type === "SOLID");
    p.text = node.characters ?? "";
    p.font = { family: st.fontFamily, weight: st.fontWeight, size: st.fontSize, align: (st.textAlignHorizontal ?? "LEFT").toLowerCase(), valign: (st.textAlignVertical ?? "TOP").toLowerCase(), spacing: num(st.letterSpacing), line: st.lineHeightPx ? num(st.lineHeightPx) : undefined, italic: st.italic || undefined, color: f ? css(f.color, f.opacity ?? 1) : "#000" };
  } else {
    const bg = [];
    for (const f of [...fills].reverse()) {
      if (f.type === "SOLID") bg.push(`linear-gradient(${css(f.color, f.opacity ?? 1)}, ${css(f.color, f.opacity ?? 1)})`);
      else if (f.type.startsWith("GRADIENT")) {
        const g = gradient(f, w, h);
        if (g) bg.push(g);
      } else if (f.type === "IMAGE" && f.imageRef) {
        imageRefs.add(f.imageRef);
        p.image = { ref: f.imageRef, mode: f.scaleMode ?? "FILL" };
      }
    }
    if (bg.length) p.bg = bg.join(", ");
    const r = node.rectangleCornerRadii ?? (node.cornerRadius ? Array(4).fill(node.cornerRadius) : null);
    if (node.type === "ELLIPSE") p.radius = "50%";
    else if (r) p.radius = r.map((x) => `${num(x)}px`).join(" ");
    const stroke = (node.strokes ?? []).find((s) => s.visible !== false && s.type === "SOLID");
    if (stroke && node.strokeWeight) p.stroke = { w: num(node.strokeWeight), color: css(stroke.color, stroke.opacity ?? 1) };
  }
  const filters = [];
  for (const e of node.effects ?? []) {
    if (e.visible === false) continue;
    if (e.type === "DROP_SHADOW") filters.push(`drop-shadow(${num(e.offset?.x)}px ${num(e.offset?.y)}px ${num((e.radius ?? 0) / 2)}px ${css(e.color)})`);
    else if (e.type === "LAYER_BLUR") filters.push(`blur(${num((e.radius ?? 0) / 2)}px)`);
  }
  if (filters.length) p.filter = filters.join(" ");
  if (BLEND[node.blendMode]) p.blend = BLEND[node.blendMode];
  if (node.clipsContent) p.clip = true;
  if (node.isMask) p.mask = true;
  return p;
}

const hashOf = (paint) => JSON.stringify(paint);

function stateOf(node) {
  if (!node) return null;
  const t = node.relativeTransform ?? [[1, 0, 0], [0, 1, 0]];
  const hidden = node.visible === false;
  return { m: [num(t[0][0], 1), num(t[1][0]), num(t[0][1]), num(t[1][1], 1), num(t[0][2]), num(t[1][2])], w: num(node.size?.x ?? node.absoluteBoundingBox?.width), h: num(node.size?.y ?? node.absoluteBoundingBox?.height), o: hidden ? 0 : num(node.opacity ?? 1, 1) };
}

const sameState = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Merges the same layer from every frame into one spec: its look, its state in each frame and its children. */
function merge(nodes, parentNodes, isRoot) {
  const first = nodes.find(Boolean);
  const paints = nodes.map((n) => (n ? hashOf(paintOf(n)) : null));
  const looks = [...new Set(paints.filter(Boolean))];
  const hasChildren = nodes.some((n) => (n?.children ?? []).length > 0);
  const variants = !hasChildren && looks.length > 1 ? looks : [null];
  const specs = variants.map((look, vi) => {
    const states = nodes.map((n, i) => {
      const st = n ? stateOf(n) : null;
      if (isRoot) return { m: [1, 0, 0, 1, 0, 0], w: st?.w ?? 0, h: st?.h ?? 0, o: 1 };
      if (!st) return null;
      return look && paints[i] !== look ? { ...st, o: 0 } : st;
    });
    // frames that lack the layer keep its closest known state, invisible
    let known = states.find(Boolean);
    const filled = states.map((s) => {
      if (s) known = s;
      return s ?? { ...known, o: 0 };
    });
    const spec = { n: variants.length > 1 ? `${first.name}#${vi}` : first.name, t: first.type };
    spec.p = paintOf(look ? nodes.find((n, i) => n && paints[i] === look) : first);
    spec.s = filled.every((s) => sameState(s, filled[0])) ? [filled[0]] : filled;
    return spec;
  });
  if (hasChildren) {
    const keyed = nodes.map((n) => {
      const seen = new Map();
      return new Map((n?.children ?? []).map((c) => {
        const k = (seen.get(c.name) ?? 0);
        seen.set(c.name, k + 1);
        return [`${c.name}\u0000${k}`, c];
      }));
    });
    const keys = [];
    for (const m of keyed) for (const k of [...m.keys()]) if (/^Screenshot /.test(k)) m.delete(k); // pasted reference pictures, not part of the animation
    for (const m of keyed) for (const k of m.keys()) if (!keys.includes(k)) keys.push(k);
    specs[0].c = keys.flatMap((k) => merge(keyed.map((m) => m.get(k) ?? null), nodes, false));
  }
  return isRoot ? specs[0] : specs;
}

const root = merge(frameNodes, null, true);
const background = (frameNodes[0].backgroundColor && frameNodes[0].fills?.length === 0 ? css(frameNodes[0].backgroundColor) : null) ?? (frameNodes[0].fills?.[0]?.color ? css(frameNodes[0].fills[0].color) : null);
if (frameNodes[0].fills?.length) delete root.p.bg;

// ------------------------------------------------------------------ images

const outDir = join(ROOT, "frontend/public/animations/images"); // shared: the same Mittens art is in several animations
const images = {};
if (imageRefs.size) {
  mkdirSync(outDir, { recursive: true });
  const map = (await api(`/files/${FILE}/images`)).meta.images;
  for (const ref of imageRefs) {
    const res = await fetch(map[ref]);
    const type = res.headers.get("content-type") ?? "image/png";
    const ext = type.includes("jpeg") ? "jpg" : type.includes("webp") ? "webp" : "png";
    writeFileSync(join(outDir, `${ref}.${ext}`), Buffer.from(await res.arrayBuffer()));
    images[ref] = `/animations/images/${ref}.${ext}`;
  }
}

const data = {
  name,
  width: frameNodes[0].size?.x ?? 1728,
  height: frameNodes[0].size?.y ?? 1117,
  background,
  steps: steps.map((s) => ({ hold: s.hold, dur: s.dur, ease: s.ease, kind: s.kind })),
  loop: loop ? loopBack : null,
  images,
  frames: frameNodes.map((f) => f.name),
  root,
};
const dataDir = join(ROOT, "frontend/src/features/animations/data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, `${name}.json`), JSON.stringify(data));
console.log(`${name}: ${N} frames, ${steps.reduce((t, s) => t + s.hold + s.dur, 0)} ms, ${Object.keys(images).length} images`);
