import { execFileSync } from "node:child_process";
import { cpSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const version = "3.12.12";

export function stageMacosMlx(root, backend, scratch) {
  if (process.arch !== "arm64") return;
  const env = { ...process.env, UV_PYTHON_INSTALL_DIR: join(scratch, "python") };
  const uv = (args, options = {}) => execFileSync("uv", args, { env, ...options });
  uv(["python", "install", "--no-bin", version], { stdio: "inherit" });
  const installed = uv(["python", "find", "--managed-python", version], { encoding: "utf8" }).trim();
  const target = join(backend, "native", "mlx");
  cpSync(resolve(dirname(installed), ".."), target, { recursive: true, verbatimSymlinks: true });
  const python = join(target, "bin", "python3.12");
  uv(["pip", "install", "--python", python, "--target", join(target, "lib", "python3.12", "site-packages"),
    "--no-deps", "--strict", "--requirement", join(root, "scripts", "lib", "macos-mlx-requirements.txt")],
  { stdio: "inherit" });

  const identity = process.env.APPLE_SIGNING_IDENTITY || "-";
  const sign = (file) => execFileSync("codesign", ["--force", "--sign", identity, file]);
  for (const entry of readdirSync(join(target, "lib"), { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.(?:so|dylib)$/.test(entry.name)) sign(join(entry.parentPath, entry.name));
  }
  sign(python);
  const result = execFileSync(python, ["-I", "-B", join(backend, "src", "llm", "mlxWorker.py"), "--probe"], {
    env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 30_000,
  });
  if (result.trim() !== "2") throw new Error("The bundled MLX worker did not execute on the Apple GPU.");
}
