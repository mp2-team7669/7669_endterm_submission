import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteStaticCopy } from "vite-plugin-static-copy";
import { fileURLToPath } from "node:url";

const host = process.env.TAURI_DEV_HOST;
// Phone builds load mobile/main.tsx (the wireframe screens and the desktop panels), not the desktop pages. The agent
// worker and its models run in the webview as on desktop; signing and the LLM go through the embedded Node sidecar.
const mobile = ["android", "ios"].includes(process.env.TAURI_ENV_PLATFORM ?? "");

// https://vite.dev/config/
export default defineConfig({
  // Phone builds: code that reaches desktop-only features (the chat and its agent worker) checks this flag.
  // Shipped test builds (PAWS_SHIP=1: build-scripts/linux/ship.sh, or `PAWS_SHIP=1 pnpm bundle`): keep the dev tools, hide the PR badge.
  define: { "import.meta.env.VITE_PAWS_PHONE": JSON.stringify(mobile ? "1" : ""), "import.meta.env.VITE_PAWS_SHIP": JSON.stringify(process.env.PAWS_SHIP === "1" ? "1" : "") },
  plugins: [
    react(),
    ...(mobile
      ? [{ name: "paws-mobile-entry", transformIndexHtml: { order: "pre" as const, handler: (html: string) => html.replace("/src/main.tsx", "/src/mobile/main.tsx").replace("width=device-width, initial-scale=1.0", "width=device-width, initial-scale=1.0, viewport-fit=cover") } }]
      : []),
    viteStaticCopy({
      // Don't fail while backend/assets/ is still empty (before the first training export)
      silent: true,
      targets: [
        // The agent's assets: models + JSON configs from the backend package: backend/assets/config/x.json → /agent-assets/config/x.json
        // Phone: encoder_v2 ships (90 MB): the tagger-only chat still asks IntentClassifierV2 for the intent-safety read
        // and the read route (turnV2.ts), which without it failed open on every message. Not the v1 encoder, which only
        // classifyIntent uses and the app never calls; nor the guard and judge folders (~68 MB each): they run in the
        // sidecar, from the native libraries prepare-android.mjs ships.
        {
          src: [
            "../backend/assets/**/*",
            ...(mobile
              ? [
                  "!../backend/assets/models/encoder.onnx",
                  "!../backend/assets/models/prompt-guard-deberta-xsmall/**",
                  "!../backend/assets/models/tool-guard-deberta-xsmall/**",
                  "!../backend/assets/models/tinydeberta-align/**",
                ]
              : []),
          ],
          dest: "agent-assets",
          rename: { stripBase: 2 },
        },
        // ONNX Runtime WebAssembly files (loaded at runtime from /ort/, not bundled)
        // Phone: only the build `import "onnxruntime-web"` loads (ort.bundle.min.mjs → the jsep files), not the other three.
        { src: `../backend/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded${mobile ? ".jsep" : "*"}.{wasm,mjs}`, dest: "ort", rename: { stripBase: true } },
        // Phone builds also carry the embedded Node sidecar (scripts/prepare-android.mjs builds it); Rust writes it out on first start.
        ...(mobile ? [{ src: "src-tauri/gen/phone-bridge/**/*", dest: "phone-bridge", rename: { stripBase: 3 } }] : []),
      ],
    }),
  ],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  worker: {
    format: "es",
    // The agent worker bundles the harness pipeline, which reaches security/alignmentCheck.ts. Its
    // `import("node-llama-cpp")` only runs in Node (the judge runs in the sidecar), so it is left
    // out of the worker bundle instead of being followed into Node-only code.
    rolldownOptions: { external: ["node-llama-cpp"] },
  },

  // Vite options tailored for Tauri development
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    // 3. tell Vite to ignore watching `src-tauri`
    watch: { ignored: ["**/src-tauri/**"] },
  },
});
