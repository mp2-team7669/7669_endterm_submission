// @pipeline near-ai
/**
 * The order a cloud model call falls back in, and the user's say at each step (the app's lib/llmChoice.ts and the
 * terminal's harness platform both wrap their transport with it, so the order lives here once):
 *   1. NEAR AI through the Routstr node, paid with the zkAPI note (zkapiFlow.ts; nothing to ask);
 *   2. the node route failed (the note can't pay, or the node is down) and the user set their own NEAR AI key
 *      (`nearKeyAvailable`): asked, then NEAR AI directly with that key (provider "near_key_fallback");
 *   3. NEAR AI failed and the user set an OpenRouter key (`fallbackAvailable`): asked, then OpenRouter, unattested.
 * When the user picked their own NEAR AI key over zkAPI (`first: "near_key"`), step 1 is skipped: the key answers
 * without a question (provider "near_key") and step 3 follows as above. A "no" skips that step: the next one is still offered, and with none left the error stands. Each answer is kept for
 * FALLBACK_MEMORY_MS so the LLM loop's retries of one message don't ask again. Browser-safe: types only.
 */
import type { LlmRequestWire, LlmResponse } from "../schemas/harness";

export const FALLBACK_MEMORY_MS = 60_000;

export interface FallbackQuestions {
  /** "The PAWS node can't answer (reason). Use your own NEAR AI key? NEAR then sees your account." */
  nearKey(reason: string): Promise<boolean>;
  /** "NEAR AI can't answer (reason). Use OpenRouter, unattested?" */
  openRouter(reason: string): Promise<boolean>;
}

type Complete = (req: LlmRequestWire) => Promise<LlmResponse>;

/** Which NEAR AI route the user picked: the PAWS node paid with zkAPI (default), or their own NEAR AI key. */
export type NearRoute = "zkapi" | "near_key";

export interface FallbackOrderOptions {
  /** Read on every call, so a change in the picker applies to the next call. */
  first?: () => NearRoute;
  now?: () => number;
}

export function withFallbackOrder(complete: Complete, ask: FallbackQuestions, opts: FallbackOrderOptions = {}): Complete {
  const now = opts.now ?? Date.now;
  const memory: Partial<Record<keyof FallbackQuestions, { allow: boolean; until: number }>> = {};
  const allowed = async (q: keyof FallbackQuestions, reason: string): Promise<boolean> => {
    const kept = memory[q];
    if (kept && kept.until > now()) return kept.allow;
    const allow = await ask[q](reason);
    memory[q] = { allow, until: now() + FALLBACK_MEMORY_MS };
    return allow;
  };
  return async (req) => {
    let res: LlmResponse;
    if (opts.first?.() === "near_key") {
      res = await complete({ ...req, provider: "near_key", askBeforeFallback: true });
    } else {
      res = await complete({ ...req, provider: "near", askBeforeFallback: true });
      if (!res.ok && res.error.nearKeyAvailable && (await allowed("nearKey", res.error.message))) {
        res = await complete({ ...req, provider: "near_key_fallback", askBeforeFallback: true });
      }
    }
    if (!res.ok && res.error.fallbackAvailable && (await allowed("openRouter", res.error.message))) {
      return complete({ ...req, provider: "openrouter_fallback" });
    }
    return res;
  };
}
