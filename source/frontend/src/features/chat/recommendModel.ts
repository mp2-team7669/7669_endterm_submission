import type { SystemSpecs } from "@/lib/backend";

export interface ParsedSystemSpecs {
  cores: number;
  ramGb: number;
  vramGb: number | null;
}

const DEFAULT_MODEL_ORDER = [
  "llama-3.2-1b",
  "llama-3.2-3b",
  "qwen3-4b",
  "qwen3-8b",
  "mistral-nemo-12b",
] as const;

export function parseSystemSpecs(specs: SystemSpecs): ParsedSystemSpecs | null {
  const coreMatch = specs.cpu.match(/(\d+)\s*cores?\b/i);
  const ramMatch = specs.memory.match(/(\d+(?:\.\d+)?)\s*(?:gb|gib)\b/i);
  const vramGbMatch = specs.gpu.match(/(\d+(?:\.\d+)?)\s*(?:gb|gib)(?:\s*vram)?\b/i);
  const vramMbMatch = !vramGbMatch ? specs.gpu.match(/(\d+(?:\.\d+)?)\s*(?:mb|mib)(?:\s*vram)?\b/i) : null;
  if (!coreMatch && !ramMatch && !vramGbMatch && !vramMbMatch) return null;

  const cores = coreMatch ? Number(coreMatch[1]) : 0;
  const ramGb = ramMatch ? Number(ramMatch[1]) : 0;
  const vramGb = vramGbMatch
    ? Number(vramGbMatch[1])
    : vramMbMatch
      ? Number(vramMbMatch[1]) / 1024
      : null;

  if (!Number.isFinite(cores) || !Number.isFinite(ramGb)) return null;
  return { cores, ramGb, vramGb: vramGb !== null && Number.isFinite(vramGb) ? vramGb : null };
}

/**
 * Pick the best-fitting local model ID based on device VRAM when available,
 * falling back to CPU cores and RAM when no GPU VRAM is reported.
 * Returns null when system specs are not available yet so no hardcoded badge is shown.
 */
export function recommendLocalModel(
  specs: SystemSpecs | null,
  availableIds?: readonly string[],
): string | null {
  if (!specs) return null;
  const parsed = parseSystemSpecs(specs);
  if (!parsed) return null;

  const { cores, ramGb, vramGb } = parsed;
  const available = availableIds ? new Set(availableIds) : new Set<string>(DEFAULT_MODEL_ORDER);
  const pickFirstAvailable = (candidates: readonly string[]): string | null =>
    candidates.find((id) => available.has(id)) ?? null;

  if (ramGb >= 24 && /\bmetal\b/i.test(specs.gpu) && available.has("mistral-nemo-12b-mlx")) {
    return "mistral-nemo-12b-mlx";
  }
  if (vramGb !== null && vramGb > 0) {
    if (vramGb >= 8) {
      return pickFirstAvailable(["mistral-nemo-12b", "qwen3-8b", "qwen3-4b", "llama-3.2-3b", "llama-3.2-1b"]);
    }
    if (vramGb >= 6) {
      return pickFirstAvailable(["qwen3-8b", "qwen3-4b", "llama-3.2-3b", "llama-3.2-1b"]);
    }
    if (vramGb >= 4) {
      return pickFirstAvailable(["qwen3-4b", "llama-3.2-3b", "llama-3.2-1b"]);
    }
    if (vramGb >= 2) {
      return pickFirstAvailable(["llama-3.2-3b", "llama-3.2-1b"]);
    }
    return pickFirstAvailable(["llama-3.2-1b", "llama-3.2-3b"]);
  }

  if (cores >= 8 && ramGb >= 32) {
    return pickFirstAvailable(["qwen3-8b", "qwen3-4b", "llama-3.2-3b", "llama-3.2-1b"]);
  }
  if (cores >= 8 && ramGb >= 16) {
    return pickFirstAvailable(["qwen3-4b", "llama-3.2-3b", "llama-3.2-1b"]);
  }
  if (cores >= 4 && ramGb >= 8) {
    return pickFirstAvailable(["llama-3.2-3b", "llama-3.2-1b"]);
  }
  return pickFirstAvailable(["llama-3.2-1b", "llama-3.2-3b"]);
}
