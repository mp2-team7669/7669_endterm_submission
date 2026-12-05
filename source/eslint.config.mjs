// Lint for the workspace (`pnpm lint`, run by .github/ci.py).
// JavaScript only for now: typescript-eslint does not support TypeScript 7 (the version this repo uses), so .ts/.tsx
// files are checked by `pnpm typecheck` until it does (https://github.com/typescript-eslint/typescript-eslint/issues/10940).
import js from "@eslint/js";

const node = {
  process: "readonly",
  console: "readonly",
  Buffer: "readonly",
  URL: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  // Node 18+ globals (the phone's nodejs-mobile is Node 18)
  fetch: "readonly",
  TextDecoder: "readonly",
  TextEncoder: "readonly",
};

export default [
  { ignores: ["**/node_modules/**", "**/dist/**", "**/target/**", "**/.venv/**", "third_party/**", "models/**", "frontend/src-tauri/gen/**", "frontend/src-tauri/binaries/**", "backend/native/**", "router-server/.upstream/**", "ZKRoutstr-API/Server/zkapi/**", "ZKRoutstr-API/Server/routstr-core/**", "ZKRoutstr-API/Server/routstr-confidential/**", "ZKRoutstr-API/Server/state/**"] },
  js.configs.recommended,
  { files: ["**/*.{js,mjs,cjs}"], languageOptions: { globals: node } },
];
