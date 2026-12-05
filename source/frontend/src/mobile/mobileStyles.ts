// @pipeline ui
import type { CSSProperties } from "react";

export const shell: CSSProperties = {
  width: "min(100vw, 402px)",
  margin: "0 auto",
  background: "#fbf6ee",
  color: "#1a1a1a",
  fontFamily: '"Inter Variable", Inter, system-ui, sans-serif',
};

export const nav: CSSProperties = {
  display: "flex",
  gap: 12,
  overflowX: "auto",
  padding: "8px 16px",
  borderBottom: "1px solid #eadcc8",
};

export const navLink: CSSProperties = {
  color: "#47408a",
  fontSize: 12,
  fontWeight: 600,
  textDecoration: "none",
  whiteSpace: "nowrap",
};

export const frameSlot: CSSProperties = { width: 402, height: 874, overflow: "hidden" };

export const previewNote: CSSProperties = {
  margin: "12px 16px 0",
  padding: "8px 10px",
  borderRadius: 8,
  background: "#f5eadb",
  color: "#6d655b",
  fontSize: 12,
  textAlign: "center",
};
