import { networks, tokenLogos } from "@/lib/images";
import { square, u } from "@/lib/scale";

/** Figma exports for the tokens that have one (see lib/images.ts). */
const imageLogos: Record<string, string> = {
  ETH: tokenLogos.ETH,
  DAI: tokenLogos.DAI,
  ARB: networks.find((n) => n.id === "arbitrum")!.logo,
  OP: networks.find((n) => n.id === "optimism")!.logo,
  ZK: networks.find((n) => n.id === "zksync")!.logo,
};

/** Fallback marks drawn in SVG for tokens without an exported logo yet. */
const drawn: Record<string, { bg: string; fg: string; text: string }> = {
  USDC: { bg: "#2775ca", fg: "#ffffff", text: "$" },
  USDT: { bg: "#26a17b", fg: "#ffffff", text: "₮" },
  WETH: { bg: "#dcd8f3", fg: "#4a3f8d", text: "W" },
  WBTC: { bg: "#f09242", fg: "#ffffff", text: "₿" },
  LINK: { bg: "#2a5ada", fg: "#ffffff", text: "L" },
  UNI: { bg: "#ff007a", fg: "#ffffff", text: "U" },
  AAVE: { bg: "#9391f7", fg: "#ffffff", text: "A" },
  PEPE: { bg: "#3d8130", fg: "#ffffff", text: "P" },
  EURC: { bg: "#2775ca", fg: "#ffffff", text: "€" },
  PYUSD: { bg: "#0070e0", fg: "#ffffff", text: "P" },
  GHO: { bg: "#c9b3f9", fg: "#2b2d3c", text: "G" },
  USDE: { bg: "#111111", fg: "#ffffff", text: "E" },
};

const networkLogo = (name: string) => networks.find((n) => n.name === name)?.logo;

interface TokenIconProps {
  symbol: string;
  size?: number;
  /** Network name ("Base", "Arbitrum"...): adds the small network badge in the corner, as in the Figma lists. */
  network?: string;
}

/** Round token logo, optionally with a network badge. ETH sits on a soft lavender disc, as in the Figma token list. */
export function TokenIcon({ symbol, size = 24, network }: TokenIconProps) {
  const badge = network ? networkLogo(network) : undefined;
  return (
    <span aria-hidden="true" style={{ position: "relative", display: "inline-grid", flex: "none", ...square(size) }}>
      <Mark symbol={symbol} size={size} />
      {badge && (
        <img
          src={badge}
          alt=""
          draggable={false}
          style={{ position: "absolute", right: u(-2), bottom: u(-2), ...square(size * 0.42), borderRadius: "50%", background: "#fff", boxShadow: "0 0 0 1.5px #fff" }}
        />
      )}
    </span>
  );
}

function Mark({ symbol, size }: { symbol: string; size: number }) {
  const src = imageLogos[symbol];
  if (src) {
    const onDisc = symbol === "ETH" || symbol === "DAI";
    return (
      <span style={{ display: "inline-grid", placeItems: "center", ...square(size), borderRadius: "50%", background: onDisc ? "var(--color-token-disc, #ebe9f6)" : undefined }}>
        <img src={src} alt="" style={square(onDisc ? size * 0.78 : size)} draggable={false} />
      </span>
    );
  }

  const logo = drawn[symbol] ?? { bg: "#e5d2bd", fg: "#24221f", text: symbol.slice(0, 2) };
  return (
    <svg viewBox="0 0 24 24" focusable="false" style={{ flex: "none", ...square(size) }}>
      <circle cx="12" cy="12" r="12" fill={logo.bg} />
      <text x="12" y="12" dy="0.35em" textAnchor="middle" fill={logo.fg} fontSize={logo.text.length > 1 ? 9 : 12} fontWeight="700" fontFamily="var(--font-sans)">
        {logo.text}
      </text>
    </svg>
  );
}
