// @pipeline ui
import type { CSSProperties, ReactNode } from "react";
import mittens from "./figma/mittens.webp";

export type FigmaBox = { x: number; y: number; w: number; h: number };

export type FigmaTextStyle = {
  fontFamily: string;
  fontSize?: number;
  fontWeight?: number;
  lineHeight?: number;
  letterSpacing?: number;
  textAlign?: "left" | "center" | "right" | "justify";
  color: string;
  textTransform?: "uppercase" | "lowercase";
};

export type FigmaSvg = {
  fillPaths: { path: string; rule: string }[];
  strokePaths: { path: string; rule: string }[];
  fill: string;
  stroke?: string | null;
  strokeWidth: number;
};

export type FigmaNode = {
  type: string;
  name?: string;
  text?: string;
  textStyle?: FigmaTextStyle;
  box?: FigmaBox;
  background?: string;
  imageFill?: boolean;
  stroke?: { color: string; width: number };
  radius?: number | string;
  shadow?: string;
  opacity?: number;
  /** Degrees, Figma's sign (counter-clockwise); `box` is then the rotated shape's bounding box. */
  rotation?: number;
  clips?: boolean;
  shape?: { fill: string; stroke?: string | null; strokeWidth: number; ellipse?: boolean; radius?: number | string };
  svg?: FigmaSvg;
  children?: FigmaNode[];
};

const FONT_STACK = '"Inter Variable", Inter, system-ui, sans-serif';
const MONO_STACK = '"Roboto Mono", ui-monospace, monospace';

/**
 * The wireframes are light only: their fixed hex colours are the app's light tokens, so on a device each one maps to
 * the matching theme variable (the hex stays as the fallback) and the screens follow dark mode.
 */
const TONES: Readonly<Record<string, string>> = {
  "#1a1a1a": "--paws-text",
  "#000000": "--paws-text",
  "#eadcc8": "--paws-border",
  "#47408a": "--paws-primary",
  "#fbf6ee": "--paws-bg",
  "#f5eadb": "--paws-surface-strong",
  "#fffdf8": "--paws-surface",
  "#66635b": "--paws-muted",
  "#6d655b": "--paws-muted",
  "#8a8474": "--paws-muted",
  "#635b4c": "--paws-muted",
};
/** `ink`: white drawn on top (text, icons) is the on-primary colour; white as a background is a surface. */
function tone(color: string | undefined, device: boolean, ink = false): string | undefined {
  if (!device || !color) return color;
  const key = color.toLowerCase();
  if (key === "#ffffff") return ink ? "var(--paws-primary-text, #ffffff)" : "var(--paws-surface, #ffffff)";
  const token = TONES[key];
  return token ? `var(${token}, ${color})` : color;
}

/** A tappable rectangle in frame coordinates that opens another `/m/...` route (a plain hash link). */
export type FigmaLink = { box: readonly [number, number, number, number]; to: string; label: string };

/**
 * Lowest text any descendant shows, in this node's coordinates (clipping descendants stop at their own box).
 * Text, not shapes: art that bleeds past a thumbnail's clip is cropped on purpose, a list running past is not.
 */
function contentBottom(node: FigmaNode): number {
  return Math.max(
    0,
    ...(node.children ?? []).map((child) => {
      const y = child.box?.y ?? 0;
      if (child.type === "TEXT") return y + (child.box?.h ?? 0);
      const inner = contentBottom(child);
      return inner === 0 ? 0 : y + (child.clips ? Math.min(child.box?.h ?? 0, inner) : inner);
    }),
  );
}

function singleLine(node: FigmaNode): boolean {
  const lineHeight = node.textStyle?.lineHeight ?? (node.textStyle?.fontSize ?? 16) * 1.2;
  return !node.text?.includes("\n") && (node.box?.h ?? 0) < lineHeight * 1.5;
}

// The phone draws its own status bar and home indicator, so the wireframe's copies are left out on a device.
function isSystemChrome(node: FigmaNode): boolean {
  if (node.box?.w === 134 && node.box.h === 5) return true;
  return node.box?.y === 0 && node.box.h === 54 && (node.children ?? []).some((child) => child.text === "9:41");
}

/**
 * Spare height on a taller phone (gesture navigation instead of buttons, a longer screen), in frame pixels: set by
 * mobile/main.tsx as --m-slack. The Home panels grow by it and the Mittens composer sits on the bottom edge.
 */
const boxKey = (box: FigmaBox) => `${box.x},${box.y},${box.w},${box.h}`;
// Home frames, by box (the packed frames carry no layer names): the Mittens / Tokens / NFTs panels, then the composer.
const GROWS = new Set(["0,0,402,874", "16,394,370,446", "16,436,370,404"]);
const PINNED = new Set(["0,342,370,52", "173,404,127,44", "311,404,59,44"]);
/** The wireframe's Home top bar: the phone draws it live (mobile/device.tsx HomeTopBar). */
const HOME_TOP_BAR = "16,62,370,56";
/** The wireframe's Buy / Swap / Send / Receive row: the phone shows one Actions menu at the balance instead. */
const HOME_ACTIONS = "16,216,370,72";
/** On a device the Home frame keeps only its balance; the tab bar and panel are live (mobile/device.tsx HomePanel). */
const HOME_ROOT = "0,0,402,874";
const HOME_KEEP = new Set(["16,130,370,72"]);
/** The Mittens tab's static greeting, suggestions and composer: the phone shows the live chat there (`liveChat`). */
export const MITTENS_PANEL = "16,394,370,446";
function slackStyle(node: FigmaNode): CSSProperties {
  if (!node.box) return {};
  const key = boxKey(node.box);
  if (GROWS.has(key)) return { height: `calc(${node.box.h}px + var(--m-slack, 0px))` };
  if (PINNED.has(key)) return { top: `calc(${node.box.y}px + var(--m-slack, 0px))` };
  return {};
}

function boxStyle(box: FigmaBox | undefined, rotation = 0): CSSProperties {
  if (!box) return {};
  if (!rotation) return { position: "absolute", left: box.x, top: box.y, width: box.w, height: box.h };
  // Recover the unrotated size from the bounding box, then rotate it about the box's centre.
  const rad = (rotation * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  const w = (box.w * c - box.h * s) / (c * c - s * s);
  const h = (box.h * c - box.w * s) / (c * c - s * s);
  return {
    position: "absolute",
    left: box.x + (box.w - w) / 2,
    top: box.y + (box.h - h) / 2,
    width: w,
    height: h,
    transform: `rotate(${-rotation}deg)`,
  };
}

/** Wireframe text → the text to show instead (e.g. the placeholder wallet name → the real one). */
export type FigmaTexts = Readonly<Record<string, string>>;

/** Row text → `/m/...` route: the row holding that text becomes the link, so it scrolls with its list. */
export type FigmaRowLinks = Readonly<Record<string, string>>;

export function FigmaNodeView({
  node,
  device = false,
  texts,
  rowLinks,
  home = false,
  liveChat = false,
}: {
  node: FigmaNode;
  device?: boolean;
  texts?: FigmaTexts;
  rowLinks?: FigmaRowLinks;
  /** The Mittens panel is drawn live (an overlay), so the wireframe's copy is left out. */
  liveChat?: boolean;
  /** A Home frame on a device: the top bar is left out (drawn live) and the panels use spare screen height. */
  home?: boolean;
}) {
  if (node.type === "TEXT") {
    const s = node.textStyle;
    const style: CSSProperties = {
      ...boxStyle(node.box),
      fontFamily: s?.fontFamily?.includes("Mono") ? MONO_STACK : FONT_STACK,
      fontSize: s?.fontSize,
      fontWeight: s?.fontWeight,
      lineHeight: s?.lineHeight ? `${s.lineHeight}px` : undefined,
      letterSpacing: s?.letterSpacing,
      textAlign: s?.textAlign,
      color: tone(s?.color, device, true),
      textTransform: s?.textTransform,
      // A one-line Figma label never wraps (its frozen box can be a few px narrower than the browser's text).
      whiteSpace: singleLine(node) ? "pre" : "pre-wrap",
      margin: 0,
    };
    // `in`, not truthiness: a replacement of "" blanks the wireframe's text.
    return <div style={style}>{node.text !== undefined && texts && node.text in texts ? texts[node.text] : node.text}</div>;
  }

  if (node.type === "VECTOR") {
    // A rotated vector's paths are in its own unrotated frame, so size the viewBox from the unrotated box.
    const placed = boxStyle(node.box, node.rotation);
    const w = Number(placed.width) || 0;
    const h = Number(placed.height) || 0;
    if (node.svg) {
      const svg = node.svg;
      return (
        <svg
          style={placed}
          width={w}
          height={h}
          viewBox={`0 0 ${w} ${h}`}
          fill="none"
          aria-hidden="true"
        >
          {svg.fillPaths.map((p, i) => (
            <path key={`f${i}`} d={p.path} fill={tone(svg.fill, device, true)} fillRule={p.rule === "evenodd" ? "evenodd" : "nonzero"} />
          ))}
          {/* Figma's strokeGeometry is the stroke's outline already, so it is filled, not stroked again. */}
          {svg.strokePaths.map((p, i) => (
            <path key={`s${i}`} d={p.path} fill={tone(svg.stroke || svg.fill, device, true)} fillRule="nonzero" />
          ))}
        </svg>
      );
    }
    const shape = node.shape;
    const style: CSSProperties = {
      ...boxStyle(node.box, node.rotation),
      background: shape?.fill && shape.fill !== "none" ? tone(shape.fill, device) : undefined,
      border: shape?.stroke ? `${shape.strokeWidth}px solid ${tone(shape.stroke, device)}` : undefined,
      borderRadius: shape?.ellipse ? "50%" : (shape?.radius as number | string | undefined),
    };
    return <div style={style} />;
  }

  // Figma's "clip content" with content past the edge is a scroll area in the wireframes (long lists, Settings).
  const scrolls = node.clips && node.box !== undefined && contentBottom(node) > node.box.h + 1;
  const style: CSSProperties = {
    ...boxStyle(node.box),
    position: node.box ? "absolute" : "relative",
    // shortcut: the Mittens mascot is the only image fill in these frames; map by image ref if more arrive.
    background: node.imageFill ? `center / cover no-repeat url(${mittens})` : tone(node.background, device),
    border: node.stroke ? `${node.stroke.width}px solid ${tone(node.stroke.color, device)}` : undefined,
    borderRadius: node.radius as number | string | undefined,
    boxShadow: node.shadow,
    ...(device && home ? slackStyle(node) : {}),
    opacity: node.opacity,
    overflowX: node.clips ? "hidden" : undefined,
    overflowY: scrolls ? "auto" : node.clips ? "hidden" : undefined,
    scrollbarWidth: scrolls ? "none" : undefined,
  };
  const children = node.children
    ?.filter((child) => !(device && isSystemChrome(child)) && !(device && home && node.box && boxKey(node.box) === HOME_ROOT && child.box && !HOME_KEEP.has(boxKey(child.box))) && !(device && home && child.box && (boxKey(child.box) === HOME_TOP_BAR || boxKey(child.box) === HOME_ACTIONS || (liveChat && boxKey(child.box) === MITTENS_PANEL))))
    .map((child, i) => <FigmaNodeView key={i} node={child} device={device} texts={texts} rowLinks={rowLinks} home={home} liveChat={liveChat} />);
  const label = rowLinks && node.children?.find((child) => child.type === "TEXT" && child.text && rowLinks[child.text])?.text;
  if (label && rowLinks) {
    return (
      <a href={`#${rowLinks[label]}`} aria-label={label} style={{ ...style, display: "block", color: "inherit", textDecoration: "none" }}>
        {children}
      </a>
    );
  }
  return <div style={style}>{children}</div>;
}

/** The wireframe's status bar (top 54) and home-indicator strip (bottom 26): the phone draws its own. */
export const DEVICE_CROP = { top: 54, bottom: 26 } as const;

/**
 * One wireframe frame. `device` is the phone build: the wireframe's status bar and home-indicator strip are cropped
 * (the phone draws its own) and the rest fills the screen width, scaled by `--m-scale` (set in mobile/main.tsx).
 */
export function FigmaScreen({
  screen,
  links = [],
  rowLinks,
  device = false,
  texts,
  home = false,
  liveChat = false,
  overlay,
}: {
  screen: { nodeId?: string; width: number; height: number; root: FigmaNode };
  links?: readonly FigmaLink[];
  rowLinks?: FigmaRowLinks;
  device?: boolean;
  texts?: FigmaTexts;
  home?: boolean;
  liveChat?: boolean;
  /** Live content drawn in frame coordinates, above the wireframe (e.g. the Home top bar). */
  overlay?: ReactNode;
}) {
  const frame = (
    <div
      data-figma-node={screen.nodeId}
      style={{
        position: "relative",
        width: screen.width,
        height: device ? `calc(${screen.height}px + var(--m-slack, 0px))` : screen.height,
        overflow: "hidden",
        fontFamily: FONT_STACK,
        marginTop: device ? -DEVICE_CROP.top : undefined,
      }}
    >
      <FigmaNodeView node={screen.root} device={device} texts={texts} rowLinks={rowLinks} home={home} liveChat={liveChat} />
      {overlay}
      {links.map((link) => (
        <a
          key={`${link.to}@${link.box.join(",")}`}
          href={`#${link.to}`}
          aria-label={link.label}
          style={{ position: "absolute", left: link.box[0], top: link.box[1], width: link.box[2], height: link.box[3] }}
        />
      ))}
    </div>
  );
  if (!device) return frame;
  return (
    <div
      style={{
        width: screen.width,
        height: `calc(${screen.height - DEVICE_CROP.top - DEVICE_CROP.bottom}px + var(--m-slack, 0px))`,
        overflow: "hidden",
        margin: "0 auto",
        zoom: "var(--m-scale, 1)",
      }}
    >
      {frame}
    </div>
  );
}
