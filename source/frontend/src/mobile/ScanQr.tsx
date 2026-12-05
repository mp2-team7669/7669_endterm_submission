// @pipeline ui
// Scan QR (phone): the camera with a viewfinder. A PAWS payment-request code opens Pay a request with that link; the
// code is only handed over as text, Rust checks it there. Nothing else a code says is shown or kept.
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import jsQR from "jsqr";
import { Icon } from "@/components/Icon";

const PAY_PREFIX = "paws://pay/";
const SCAN_EVERY_MS = 150;

const corner = (pos: Record<string, number>, borders: Record<string, string>) => ({ position: "absolute" as const, width: 36, height: 36, borderColor: "#fff", borderStyle: "solid", borderWidth: 0, ...borders, ...pos });
const CORNERS = [
  corner({ top: -2, left: -2 }, { borderTopWidth: "4px", borderLeftWidth: "4px", borderTopLeftRadius: "18px" }),
  corner({ top: -2, right: -2 }, { borderTopWidth: "4px", borderRightWidth: "4px", borderTopRightRadius: "18px" }),
  corner({ bottom: -2, left: -2 }, { borderBottomWidth: "4px", borderLeftWidth: "4px", borderBottomLeftRadius: "18px" }),
  corner({ bottom: -2, right: -2 }, { borderBottomWidth: "4px", borderRightWidth: "4px", borderBottomRightRadius: "18px" }),
];

export function ScanQr() {
  const navigate = useNavigate();
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [notPaws, setNotPaws] = useState(false);

  useEffect(() => {
    let live = true;
    let timer = 0;
    let stream: MediaStream | undefined;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    async function start() {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
        const el = video.current;
        if (!live || !el) return stream.getTracks().forEach((t) => t.stop());
        el.srcObject = stream;
        await el.play();
        const tick = () => {
          if (!live) return;
          if (ctx && el.videoWidth > 0) {
            canvas.width = el.videoWidth;
            canvas.height = el.videoHeight;
            ctx.drawImage(el, 0, 0);
            const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(frame.data, frame.width, frame.height);
            if (code) {
              if (code.data.startsWith(PAY_PREFIX)) {
                live = false;
                navigate("/m/pay", { replace: true, state: { link: code.data } });
                return;
              }
              setNotPaws(true);
            }
          }
          timer = window.setTimeout(tick, SCAN_EVERY_MS);
        };
        tick();
      } catch {
        if (live) setError("The camera isn't available. Allow camera access for PAWS, or paste the link instead.");
      }
    }
    void start();
    return () => {
      live = false;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [navigate]);

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000", color: "#fff", fontFamily: "var(--paws-font)", overflow: "hidden", zIndex: 50 }}>
      <video ref={video} playsInline muted style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }} />
      <header style={{ position: "absolute", top: 0, left: 0, right: 0, display: "flex", alignItems: "center", gap: 8, padding: "calc(env(safe-area-inset-top, 0px) + 12px) 16px 12px", background: "linear-gradient(rgba(0,0,0,.6), transparent)" }}>
        <button type="button" onClick={() => navigate(-1)} aria-label="Close camera" style={{ display: "grid", placeItems: "center", width: 44, height: 44, padding: 0, border: 0, borderRadius: 22, background: "rgba(0,0,0,.4)", color: "#fff" }}>
          <Icon name="close" size={24} strokeWidth={2.2} />
        </button>
        <h1 style={{ margin: 0, color: "#fff", font: "700 20px/26px var(--paws-font)" }}>Scan QR</h1>
      </header>
      <div style={{ position: "absolute", left: "50%", top: "42%", width: 250, height: 250, transform: "translate(-50%, -50%)", borderRadius: 20, boxShadow: "0 0 0 100vmax rgba(0,0,0,.55)" }} aria-hidden>
        {CORNERS.map((style, i) => (
          <span key={i} style={style} />
        ))}
      </div>
      <footer style={{ position: "absolute", left: 0, right: 0, bottom: 0, display: "grid", justifyItems: "center", gap: 12, padding: "16px 16px calc(env(safe-area-inset-bottom, 0px) + 24px)", background: "linear-gradient(transparent, rgba(0,0,0,.7))" }}>
        <p role={error ? "alert" : "status"} style={{ margin: 0, textAlign: "center", font: "500 16px/22px var(--paws-font)", color: error || notPaws ? "#ffb4a6" : "#fff" }}>
          {error ?? (notPaws ? "That QR isn't a PAWS payment request." : "Point the camera at a PAWS payment QR.")}
        </p>
        <button type="button" onClick={() => navigate("/m/pay", { replace: true })} style={{ height: 52, width: "100%", maxWidth: 370, borderRadius: 12, border: "1px solid rgba(255,255,255,.5)", background: "rgba(0,0,0,.4)", color: "#fff", font: "600 17px/22px var(--paws-font)" }}>
          Paste a link instead
        </button>
      </footer>
    </div>
  );
}
