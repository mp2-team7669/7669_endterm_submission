/**
 * Catalog of supported local quantized GGUF models for on-device inference via node-llama-cpp.
 * These match the local models displayed in the user interface.
 */

export interface LocalModelSpec {
  id: string;
  name: string;
  sizeGb: number;
  uri: string;
  filename: string;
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
    uri: "hf:bartowski/Llama-3.2-1B-Instruct-GGUF/Llama-3.2-1B-Instruct-Q4_K_M.gguf",
    filename: "Llama-3.2-1B-Instruct-Q4_K_M.gguf",
    cpu: "4 cores, 8 GB memory",
    gpu: "Not needed",
    bestFor: "Fastest, with simpler answers.",
    fit: "Runs well on your computer.",
  },
  {
    id: "llama-3.2-3b",
    name: "Llama 3.2 3B",
    sizeGb: 2.0,
    uri: "hf:bartowski/Llama-3.2-3B-Instruct-GGUF/Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    filename: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    cpu: "4 cores, 8 GB memory",
    gpu: "Optional, 4 GB",
    bestFor: "Quick and good for everyday questions.",
    fit: "Runs well on your computer.",
  },
  {
    id: "qwen3-4b",
    name: "Qwen3 4B",
    sizeGb: 2.5,
    uri: "hf:Qwen/Qwen3-4B-GGUF/Qwen3-4B-Q4_K_M.gguf",
    filename: "Qwen3-4B-Q4_K_M.gguf",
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
    uri: "hf:Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf",
    filename: "Qwen3-8B-Q4_K_M.gguf",
    cpu: "8 cores, 16 GB memory",
    gpu: "6 GB+",
    bestFor: "Strong reasoning and reliable tool calling.",
    fit: "Runs well with 16 GB+ RAM or 6 GB+ GPU.",
  },
  {
    id: "mistral-nemo-12b",
    name: "Mistral Nemo 12B",
    sizeGb: 7.5,
    uri: "hf:bartowski/Mistral-Nemo-Instruct-2407-GGUF/Mistral-Nemo-Instruct-2407-Q4_K_M.gguf",
    filename: "Mistral-Nemo-Instruct-2407-Q4_K_M.gguf",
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
