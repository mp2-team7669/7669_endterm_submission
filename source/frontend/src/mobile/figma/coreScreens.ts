// @pipeline ui
import type { FigmaNode, FigmaSvg } from "../FigmaRender";
import packed from "./coreScreens.json";

type PackedBox = [number, number, number, number];
type PackedPath = { p: number; rule: string };
type PackedSvg = Omit<FigmaSvg, "fillPaths" | "strokePaths"> & {
  fillPaths: PackedPath[];
  strokePaths: PackedPath[];
};
type PackedNode = Omit<FigmaNode, "box" | "svg" | "children"> & {
  box?: PackedBox;
  svg?: PackedSvg;
  children?: PackedNode[];
};
type PackedScreen = {
  nodeId: string;
  name: string;
  width: number;
  height: number;
  root: PackedNode;
};

export type CoreFigmaScreen = Omit<PackedScreen, "root"> & { root: FigmaNode };

function pathAt(paths: readonly string[], index: number): string {
  const path = paths[index];
  if (path === undefined) throw new Error(`Missing Figma path ${index}`);
  return path;
}

function unpack(node: PackedNode, paths: readonly string[]): FigmaNode {
  const { box, svg, children, ...rest } = node;
  const result: FigmaNode = { ...rest };
  if (box) result.box = { x: box[0], y: box[1], w: box[2], h: box[3] };
  if (svg) {
    result.svg = {
      ...svg,
      fillPaths: svg.fillPaths.map((entry) => ({ path: pathAt(paths, entry.p), rule: entry.rule })),
      strokePaths: svg.strokePaths.map((entry) => ({ path: pathAt(paths, entry.p), rule: entry.rule })),
    };
  }
  if (children) result.children = children.map((child) => unpack(child, paths));
  return result;
}

export const CORE_SCREENS: readonly CoreFigmaScreen[] = (packed.screens as PackedScreen[]).map((screen) => ({
  nodeId: screen.nodeId,
  name: screen.name,
  width: screen.width,
  height: screen.height,
  root: unpack(screen.root, packed.paths),
}));

export function coreScreen(nodeId: string): CoreFigmaScreen {
  const screen = CORE_SCREENS.find((entry) => entry.nodeId === nodeId);
  if (!screen) throw new Error(`No Figma frame for node ${nodeId}`);
  return screen;
}
