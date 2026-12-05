// Starter prompts and model options for the UI-only build (texts from the Figma prototype).
import { NO_ZKAPI } from "@/lib/phone";

export const suggestedPrompts: string[] = [
  "What's the cheapest time to send ETH?",
  "How do I receive crypto?",
  "Send 0.1 ETH to a contact",
  "What is a Layer 2 and should I use one?",
  "How does inactivity recovery work?",
  "Explain my recent transactions",
];

export type Runtime = "cloud" | "local";

export const runtimeOptions: { value: Runtime; label: string; description: string }[] = [
  { value: "cloud", label: "Cloud", description: "Uses online models like Claude and ChatGPT. Fast, but your messages leave this computer." },
  {
    value: "local",
    label: "Local",
    description: "Runs on this computer. The most private option, but local models are less accurate than cloud ones. You'll need to download a model first.",
  },
];

/** Who answers when Mittens runs in the cloud. The agent's calls follow this choice (lib/llmChoice.ts). */
// No zkAPI route on the phone or Windows (lib/phone.ts NO_ZKAPI): they start on the user's own NEAR AI key.
export const DEFAULT_CLOUD_MODEL = NO_ZKAPI ? "near_key" : "near";

export const cloudModels: { value: string; label: string; description: string }[] = ([
  { value: "near", label: "NEAR AI", description: "Private and attested, paid anonymously with your zkAPI note through the PAWS node: NEAR never sees who asked. Over Tor. The default." },
  { value: "near_key", label: "NEAR AI · my key", description: "Private and attested, with your own NEAR AI key (Settings, AI fallback), straight to NEAR over Tor: NEAR sees the request come from your account." },
  { value: "openrouter", label: "OpenRouter", description: "Answers through OpenRouter, over Tor, with your own key (Settings, AI fallback). No attestation or end-to-end encryption." },
] satisfies { value: string; label: string; description: string }[]).filter((m) => !NO_ZKAPI || m.value !== "near");

export interface LocalModel {
  id: string;
  name: string;
  sizeGb: number;
  cpu: string;
  gpu: string;
  bestFor: string;
  /** Shown under the name in the model picker once downloaded. */
  fit: string;
}

export const localModels: LocalModel[] = [
  { id: "llama-3.2-1b", name: "Llama 3.2 1B", sizeGb: 1.3, cpu: "4 cores, 8 GB memory", gpu: "Not needed", bestFor: "Fastest, with simpler answers.", fit: "Runs well on your computer." },
  {
    id: "llama-3.2-3b",
    name: "Llama 3.2 3B",
    sizeGb: 2.0,
    cpu: "4 cores, 8 GB memory",
    gpu: "Optional, 4 GB",
    bestFor: "Quick and good for everyday questions.",
    fit: "Runs well on your computer.",
  },
  {
    id: "qwen3-4b",
    name: "Qwen3 4B",
    sizeGb: 2.5,
    cpu: "8 cores, 16 GB memory",
    gpu: "Optional, 4 GB",
    bestFor: "Balanced performance for complex questions.",
    fit: "Runs well on your computer.",
  },
  {
    id: "qwen3-8b",
    name: "Qwen3 8B",
    sizeGb: 5.0,
    cpu: "8 cores, 16 GB memory",
    gpu: "6 GB+",
    bestFor: "Strong reasoning and reliable tool calling.",
    fit: "Runs well with 16 GB+ RAM or 6 GB+ GPU.",
  },
  {
    id: "mistral-nemo-12b",
    name: "Mistral Nemo 12B",
    sizeGb: 7.5,
    cpu: "8 cores, 24 GB memory",
    gpu: "8 GB+",
    bestFor: "Highest local accuracy for complex tasks.",
    fit: "Needs more memory or an 8 GB+ GPU.",
  },
];

/** "Your computer" strip in the download dialog. Mock: will come from the native side. */
export const mockComputerSpecs = ["Apple M2 chip with 8 cores", "16 GB memory", "120 GB free storage"];
