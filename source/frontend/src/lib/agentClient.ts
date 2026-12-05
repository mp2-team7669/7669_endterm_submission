import * as Comlink from "comlink";
import type { AgentApi } from "@/workers/agent.worker";
import { createTauriPlatform } from "@paws/core/platform/tauri";
import { call } from "@/lib/backend";
import { startPrefWorker } from "@/lib/prefClient";
import { withProviderChoice } from "@/lib/llmChoice";
import { withSearchChoice } from "@/lib/webSearchChoice";
import { listenToLlmConnection } from "@/store/llmConnectionStore";
import { readOnly } from "@/lib/readOnly";

const worker = new Worker(new URL("../workers/agent.worker.ts", import.meta.url), { type: "module" });
export const agent = Comlink.wrap<AgentApi>(worker);

/**
 * Starts the agent worker (the harness pipeline) and the preference worker, whose port is handed
 * over (transferred) so the agent worker talks to it directly. Then warms the LLM path once
 * (Tor + attestation in the sidecar; no prompt is sent), fire and forget, with no UI.
 */
export async function startAgent() {
  const prefPort = startPrefWorker();
  const platform = createTauriPlatform();
  if (platform.llmRemote) platform.llmRemote = withProviderChoice(platform.llmRemote);
  platform.web = withSearchChoice();
  await agent.init(readOnly(Comlink.proxy(platform)), Comlink.transfer(prefPort, [prefPort]));
  listenToLlmConnection();
  void call("llm.warm").catch(() => {});
}
