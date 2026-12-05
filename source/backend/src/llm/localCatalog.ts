/**
 * Catalog of supported local quantized GGUF models for on-device inference via node-llama-cpp.
 * These match the local models displayed in the user interface.
 */

export interface LocalModelSpec {
  id: string;
  name: string;
  sizeGb: number;
  /** Hugging Face resolve URL at a pinned commit (never a branch), so the file can't change under the same name. */
  uri: string;
  filename: string;
  /** The file's identity, from the repo's LFS metadata at that commit; checked before any load (audit M-11). */
  sha256: string;
  sizeBytes: number;
  cpu: string;
  gpu: string;
  bestFor: string;
  fit: string;
  recommended?: boolean;
}

export interface LocalModelInfo extends LocalModelSpec {
  downloaded: boolean;
  filePath: string;
}

export const LOCAL_MODELS: readonly LocalModelSpec[] = [
  {
    id: "llama-3.2-1b",
    name: "Llama 3.2 1B",
    sizeGb: 1.3,
    uri: "https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF/resolve/067b946cf014b7c697f3654f621d577a3e3afd1c/Llama-3.2-1B-Instruct-Q4_K_M.gguf",
    filename: "Llama-3.2-1B-Instruct-Q4_K_M.gguf",
    sha256: "6f85a640a97cf2bf5b8e764087b1e83da0fdb51d7c9fab7d0fece9385611df83",
    sizeBytes: 807694464,
    cpu: "4 cores, 8 GB memory",
    gpu: "Not needed",
    bestFor: "Fastest, with simpler answers.",
    fit: "Runs well on your computer.",
  },
  {
    id: "llama-3.2-3b",
    name: "Llama 3.2 3B",
    sizeGb: 2.0,
    uri: "https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/5ab33fa94d1d04e903623ae72c95d1696f09f9e8/Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    filename: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    sha256: "6c1a2b41161032677be168d354123594c0e6e67d2b9227c84f296ad037c728ff",
    sizeBytes: 2019377696,
    cpu: "4 cores, 8 GB memory",
    gpu: "Optional, 4 GB",
    bestFor: "Quick and good for everyday questions.",
    fit: "Runs well on your computer.",
  },
  {
    id: "qwen3-4b",
    name: "Qwen3 4B",
    sizeGb: 2.5,
    uri: "https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/bc640142c66e1fdd12af0bd68f40445458f3869b/Qwen3-4B-Q4_K_M.gguf",
    filename: "Qwen3-4B-Q4_K_M.gguf",
    sha256: "7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5",
    sizeBytes: 2497280256,
    cpu: "8 cores, 16 GB memory",
    gpu: "Optional, 4 GB",
    bestFor: "Balanced performance for complex questions.",
    fit: "Runs well on your computer.",
    recommended: true,
  },
  {
    id: "qwen3-8b",
    name: "Qwen3 8B",
    sizeGb: 5.0,
    uri: "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/7c41481f57cb95916b40956ab2f0b139b296d974/Qwen3-8B-Q4_K_M.gguf",
    filename: "Qwen3-8B-Q4_K_M.gguf",
    sha256: "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785",
    sizeBytes: 5027783488,
    cpu: "8 cores, 16 GB memory",
    gpu: "6 GB+",
    bestFor: "Strong reasoning and reliable tool calling.",
    fit: "Runs well with 16 GB+ RAM or 6 GB+ GPU.",
  },
  {
    id: "mistral-nemo-12b",
    name: "Mistral Nemo 12B",
    sizeGb: 7.5,
    uri: "https://huggingface.co/bartowski/Mistral-Nemo-Instruct-2407-GGUF/resolve/a2dd64a0a76ea1bdb2bb6ab6fa5496b003c7c908/Mistral-Nemo-Instruct-2407-Q4_K_M.gguf",
    filename: "Mistral-Nemo-Instruct-2407-Q4_K_M.gguf",
    sha256: "7c1a10d202d8788dbe5628dc962254d10654c853cae6aaeca0618f05490d4a46",
    sizeBytes: 7477208192,
    cpu: "8 cores, 24 GB memory",
    gpu: "8 GB+",
    bestFor: "Highest local accuracy for complex tasks.",
    fit: "Needs more memory or an 8 GB+ GPU.",
  },
] as const;

/** List all local model specifications in the catalog. */
export function listLocalModelSpecs(): readonly LocalModelSpec[] {
  return LOCAL_MODELS;
}

/** Get specification for a specific local model by ID. */
export function getLocalModelSpec(id: string): LocalModelSpec | undefined {
  return LOCAL_MODELS.find((m) => m.id === id);
}
