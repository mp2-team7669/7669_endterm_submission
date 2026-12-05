/**
 * A length in responsive "u" units (see `--u` in styles/tokens.css): `u(28)` is 28px at the
 * 1728×1117 Figma frame and scales with the window. Use for sizes set from TSX (icons, logos).
 */
export const u = (n: number) => `calc(${n} * var(--u))`;

/** Inline style for a square icon/image of `n` u. */
export const square = (n: number) => ({ width: u(n), height: u(n) });
