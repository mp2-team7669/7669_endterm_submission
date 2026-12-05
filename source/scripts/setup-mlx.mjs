import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stageMacosMlx } from "./lib/macos-mlx.mjs";

if (process.platform !== "darwin" || process.arch !== "arm64" || Number.parseInt(release(), 10) < 24) {
  throw new Error("MLX needs Node running natively on Apple Silicon with macOS 15 or later.");
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const native = join(root, "backend", "native");
const target = join(native, "mlx");
if (existsSync(target)) {
  console.log("The PAWS MLX runtime is already set up.");
} else {
  mkdirSync(native, { recursive: true });
  const scratch = mkdtempSync(join(native, ".mlx-setup-"));
  const stagedBackend = join(scratch, "backend");
  try {
    const llm = join(stagedBackend, "src", "llm");
    mkdirSync(llm, { recursive: true });
    cpSync(join(root, "backend", "src", "llm", "mlxWorker.py"), join(llm, "mlxWorker.py"));
    stageMacosMlx(root, stagedBackend, scratch);
    renameSync(join(stagedBackend, "native", "mlx"), target);
    console.log("The PAWS MLX runtime is ready. Restart PAWS and open Local models.");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
