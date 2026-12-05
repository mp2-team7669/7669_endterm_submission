/**
 * Preference extraction (backend/src/pipeline/prefs) in its own worker. It is given NO Platform:
 * no storage, signing, RPC, sidecar or network, only the model from the app's own /agent-assets.
 * It turns one user message into suggestions; saving is done elsewhere, after the app's checks.
 *
 * Reached through a MessagePort (lib/prefClient.ts), so the agent worker can call it directly.
 */
import * as Comlink from "comlink";
import { localExtractor, type Extractor } from "@paws/core/prefs/extractor";
import { urlAssetSource } from "@paws/core/pipeline/intent/assets";

const extractor: Extractor = localExtractor(urlAssetSource("/agent-assets"));
const api: Required<Extractor> = {
  analyze: (text: string) => extractor.analyze(String(text)),
  // Goal contact-approval: one clause as a contact statement (the model's label and margin only)
  contactSignal: (text: string) => extractor.contactSignal!(String(text)),
  // A safety warning made less strict (the model's yes/no only)
  safetyLoosen: (text: string) => extractor.safetyLoosen!(String(text)),
  // What kind of chat message this is (a P&L question, ...): the chat model's label and margin only
  chatIntent: (text: string) => extractor.chatIntent!(String(text)),
};

self.addEventListener("message", (e: MessageEvent) => {
  const port = (e.data as { connect?: unknown } | null)?.connect;
  if (port instanceof MessagePort) Comlink.expose(api, port);
});
