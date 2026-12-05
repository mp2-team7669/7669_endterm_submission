// @pipeline payment-links
/** `text` as a QR code: black modules on white, with the 4-module quiet zone scanners need. */
import qrcode from "qrcode-generator";

const QUIET = 4;

export function QrCode({ text, label }: { text: string; label: string }) {
  const qr = qrcode(0, "M"); // 0 = smallest version that fits; a v2 payment link (362 chars) is version 14
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + QUIET} ${r + QUIET}h1v1h-1z`;
  const size = n + QUIET * 2;
  return (
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} style={{ width: "100%", maxWidth: 240, background: "#fff", shapeRendering: "crispEdges" }}>
      <path d={d} fill="#000" />
    </svg>
  );
}
