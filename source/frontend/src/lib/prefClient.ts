import * as Comlink from "comlink";
import type { Extractor } from "@paws/core/prefs/extractor";

/**
 * Starts the preference worker and returns a port to it. Hand the port to the agent worker (transfer
 * it); there, portExtractor(port) is the Extractor for PreferenceProvider.
 */
export function startPrefWorker(): MessagePort {
  const worker = new Worker(new URL("../workers/pref.worker.ts", import.meta.url), { type: "module" });
  const channel = new MessageChannel();
  worker.postMessage({ connect: channel.port1 }, [channel.port1]);
  return channel.port2;
}

/** The Extractor on the other end of a port from startPrefWorker. */
export function portExtractor(port: MessagePort): Extractor {
  const remote = Comlink.wrap<Required<Extractor>>(port);
  return { analyze: (text) => remote.analyze(text), contactSignal: (text) => remote.contactSignal(text), safetyLoosen: (text) => remote.safetyLoosen(text), chatIntent: (text) => remote.chatIntent(text) };
}
