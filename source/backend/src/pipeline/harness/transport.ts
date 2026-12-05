/**
 * The worker's LlmTransport: hands a masked request to the sidecar (`llm.complete`, through
 * Platform.llmRemote), which calls NEAR AI over Tor. The key and the Tor client never leave the
 * sidecar. Never throws: a sidecar that can't be reached is a retryable network error.
 */
import type { Platform } from "../../platform/types";
import { LlmResponse, type LlmRequest, type LlmTransport } from "../../schemas/harness";

export function platformTransport(remote: NonNullable<Platform["llmRemote"]>): LlmTransport {
  return {
    async complete(req: LlmRequest): Promise<LlmResponse> {
      try {
        const raw = await remote.complete({
          model: req.model,
          messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
          timeoutMs: req.timeoutMs,
          ...(req.responseSchema ? { responseSchema: req.responseSchema } : {}),
          ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}),
          ...(req.freshCircuit ? { freshCircuit: true } : {}),
          ...(req.localModel ? { localModel: req.localModel } : {}),
        });
        const parsed = LlmResponse.safeParse(raw);
        if (parsed.success) return parsed.data;
        return { ok: false, error: { kind: "unavailable", retryable: true, message: "the assistant service gave an unexpected reply" }, latencyMs: 0 };
      } catch (e) {
        // The sidecar's own reason (from our Rust or Node code, never the model's), so a failure says what failed.
        const reason = e instanceof Error ? e.message.slice(0, 200) : "";
        return { ok: false, error: { kind: "network", retryable: true, message: `the assistant service could not be reached${reason ? `: ${reason}` : ""}` }, latencyMs: 0 };
      }
    },
  };
}
