/**
 * The agent's web search, on the main thread where the user can be asked: before a query leaves the device the user
 * picks their Settings key's service, a keyless service, or cancels (webSearchStore, kept for the chat session). The
 * sidecar refuses a search from the app without that choice.
 */
import type { createTauriPlatform } from "@paws/core/platform/tauri";
import { call, getLlmStatus } from "@/lib/backend";
import { useWebSearchStore } from "@/store/webSearchStore";

type Web = ReturnType<typeof createTauriPlatform>["web"];
type SearchResults = Awaited<ReturnType<Web["search"]>>;

export function withSearchChoice(): Web {
  return {
    search: async (query) => {
      const keyed = await getLlmStatus().then((s) => s.webSearchKey ?? null, () => null);
      const choice = await useWebSearchStore.getState().ask({ query, keyed });
      if (!choice) throw new Error("The user cancelled the web search.");
      return call<SearchResults>("web.search", { query, provider: choice });
    },
  };
}
