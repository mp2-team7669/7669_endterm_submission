/**
 * Applies Mittens' provider choice to every model call the agent makes. The agent worker talks to the
 * sidecar through this wrapper (lib/agentClient.ts), so the choice and the fallback questions live here, on
 * the main thread where the user can be asked:
 *   - "NEAR AI · zkAPI" (default): the fallback order of @paws/core/llm/fallbackOrder: the PAWS node paid with the
 *     zkAPI note, then (asked) the user's own NEAR AI key, then (asked) their OpenRouter key. A "no" skips that step.
 *   - "NEAR AI · my key": the user's own NEAR AI key straight to NEAR, then (asked) their OpenRouter key.
 *   - "OpenRouter": the call goes straight to OpenRouter, never to NEAR AI.
 *   - Local models: untouched (the sidecar runs the selected local model).
 * prepareAtUnlock opens the zkAPI route's connection at unlock, prepareWhileTyping while the user types, and
 * renewConnection replaces it before the node's age limit.
 * Each fallback question is asked at most once per chat session (llmFallbackStore): the answer is kept for
 * the session, and asked again in a new one.
 */
import type { createTauriPlatform } from "@paws/core/platform/tauri";
import { withFallbackOrder } from "@paws/core/llm/fallbackOrder";
import { useAssistantStore } from "@/store/assistantStore";
import { useLlmConnectionStore } from "@/store/llmConnectionStore";
import { useLlmFallbackStore } from "@/store/llmFallbackStore";
import { call, prepareLlm } from "@/lib/backend";
import { recordModelUse } from "@/lib/modelUse";

type LlmRemote = NonNullable<ReturnType<typeof createTauriPlatform>["llmRemote"]>;

export function withProviderChoice(remote: LlmRemote): LlmRemote {
  const ask = useLlmFallbackStore.getState().ask;
  const near = withFallbackOrder(remote.complete, {
    nearKey: (reason) => ask({ kind: "nearKey", reason }),
    openRouter: (reason) => ask({ kind: "openRouter", reason }),
  }, { first: () => (useAssistantStore.getState().cloudModel === "near_key" ? "near_key" : "zkapi") });
  return {
    ...remote,
    complete: async (req) => {
      const { runtime, cloudModel } = useAssistantStore.getState();
      const res = runtime === "local" ? await remote.complete(req) : cloudModel === "openrouter" ? await remote.complete({ ...req, provider: "openrouter" }) : await near(req);
      recordModelUse(req, res, runtime === "local");
      return res;
    },
  };
}

/** At most one "the user is typing" warm-up in this window: the connection it opens stays open ~40 s idle. */
export const PREPARE_EVERY_MS = 30_000;
let lastPrepare = -Infinity;
/** A stray key press or a cleared draft opens nothing: the connection's session fee is paid only once a message is
 *  under way (a second of the setup's ~minute, at typing speed). */
export const PREPARE_MIN_CHARS = 8;

/**
 * The user typed into the composer: with "NEAR AI · zkAPI" picked, open the PAWS node's paid connection now, so its
 * ~1 minute setup runs while they write. A draft that is never sent still costs the connection's session fee. Nothing
 * is sent but the setup; any failure is left to the message itself.
 */
export function prepareWhileTyping(draft: string, now: number = Date.now()): void {
  const { runtime, cloudModel } = useAssistantStore.getState();
  if (draft.trim().length < PREPARE_MIN_CHARS || runtime !== "cloud" || cloudModel !== "near" || now - lastPrepare < PREPARE_EVERY_MS) return;
  lastPrepare = now;
  void prepareLlm("typing").catch(() => {});
}

/** At unlock the operator may not have settled the last run's connection yet (the note can't pay until it has; the
 *  flow waits ~12 s for it, zkapiFlow.ts settleWhenReady): asked again this often, at most this many times. */
export const UNLOCK_RETRY_MS = 15_000;
export const UNLOCK_TRIES = 8;

/**
 * Local data was just unlocked: with "NEAR AI · zkAPI" picked, pay and open the PAWS node's connection now, so its
 * ~1 minute setup runs before the first message; the heartbeat then keeps it open until the app locks. Costs one
 * connection's session fee per unlock, chat or not. While the last connection is still settling and none is open, it
 * asks again, so the connection doesn't wait for the user to type.
 */
export function prepareAtUnlock(tries = UNLOCK_TRIES): void {
  const { runtime, cloudModel } = useAssistantStore.getState();
  if (runtime !== "cloud" || cloudModel !== "near") return;
  // Paying (and first settling the last connection) comes before the sidecar's own "opening": show it as connecting.
  const connection = useLlmConnectionStore.getState();
  if (connection.phase === "closed") connection.set("opening");
  void prepareLlm("unlock").then(
    (s) => {
      if (tries > 1 && s.node.connection === "closed" && s.node.hold?.kind === "settling") setTimeout(() => prepareAtUnlock(tries - 1), UNLOCK_RETRY_MS);
      else useLlmConnectionStore.getState().set(s.node.connection);
    },
    () => useLlmConnectionStore.getState().set("closed"),
  );
}

/** Longest the unlock screen waits for the private AI to be ready; past it the wallet opens anyway (chat attests on use). */
export const READY_AT_UNLOCK_CAP_MS = 60_000;

/**
 * Right after the PIN, with "NEAR AI · zkAPI" picked: resolves once Tor is up and the NEAR models are attested
 * (`llm.warm`, ~30-40 s the first time, instant once cached; startAgent already began it), or after the cap. Never
 * rejects: a failed check only means chat attests again on the first message. Whether it waited at all.
 */
export async function readyAtUnlock(capMs = READY_AT_UNLOCK_CAP_MS): Promise<boolean> {
  const { runtime, cloudModel } = useAssistantStore.getState();
  if (runtime !== "cloud" || cloudModel !== "near") return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    call("llm.warm").catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, capMs);
    }),
  ]);
  clearTimeout(timer);
  return true;
}

/**
 * The sidecar says the open paid connection is near the node's 15-minute limit and the user is between messages: with
 * "NEAR AI · zkAPI" still picked, replace it now, so the next one's ~minute of setup runs while they read. With
 * another choice the old connection just runs out. Whether it asked.
 */
export function renewConnection(): boolean {
  const { runtime, cloudModel } = useAssistantStore.getState();
  if (runtime !== "cloud" || cloudModel !== "near") return false;
  void prepareLlm("renew").catch(() => {});
  return true;
}
