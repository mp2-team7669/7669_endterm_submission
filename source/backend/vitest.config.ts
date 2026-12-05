import { availableParallelism, totalmem } from "node:os";
import { defineConfig } from "vitest/config";

/**
 * Test workers by memory, not only by cores: each worker loads the intent encoder and the ONNX guard / judge, and the
 * heavy pipeline files need up to 4.5 GB, so the default (cores − 1) gets workers killed (SIGKILL) on an 8 GB laptop
 * (2 workers still were: one worker there, three on 16 GB).
 * PAWS_TEST_WORKERS overrides it.
 */
const PER_WORKER_BYTES = 5 * 1024 ** 3;
const workers = Number(process.env.PAWS_TEST_WORKERS) || Math.max(1, Math.min(availableParallelism() - 1, Math.floor(totalmem() / PER_WORKER_BYTES)));

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    maxWorkers: workers,
  },
});
