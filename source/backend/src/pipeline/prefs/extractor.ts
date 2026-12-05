/**
 * Where preference extraction runs. The provider only sees this interface: in Node and the terminal
 * it is localExtractor (in process: about 0.14 ms a message); in the app the same code runs in its
 * own worker (frontend/src/workers/pref.worker.ts), which is given no Platform at all.
 */
import type { AssetSource } from "../intent/assets";
import { analyzePreferences, type PrefSuggestion } from "./analyze";
import { ASSET_FILES } from "../intent/assets";
import { PrefModel, type ChatIntent, type ContactSignal } from "./classify";

export interface Extractor {
  analyze(text: string): Promise<PrefSuggestion[]>;
  /** Goal contact-approval: the model's view of one clause as a contact statement. Optional (older hosts). */
  contactSignal?(text: string): Promise<ContactSignal | null>;
  /** Whether the model reads the message as making a safety warning less strict (classify.ts). Optional (older hosts). */
  safetyLoosen?(text: string): Promise<boolean>;
  /** What kind of chat message this is (P&L question, price alert, ...), from config/chat_svm.json. Optional (older hosts). */
  chatIntent?(text: string): Promise<ChatIntent | null>;
}

/** Loads the model on first use; a failed load is retried on the next message. */
export function localExtractor(assets: AssetSource): Extractor {
  let model: Promise<PrefModel> | null = null;
  let chat: Promise<PrefModel> | null = null;
  const load = (): Promise<PrefModel> =>
    (model ??= PrefModel.load(assets).catch((e: unknown) => {
      model = null;
      throw e;
    }));
  // A second, separate file: loaded on its first use only.
  const loadChat = (): Promise<PrefModel> =>
    (chat ??= PrefModel.load(assets, ASSET_FILES.chatModel).catch((e: unknown) => {
      chat = null;
      throw e;
    }));
  return {
    async analyze(text) {
      return analyzePreferences(await load(), text);
    },
    async contactSignal(text) {
      return (await load()).contactSignal(text);
    },
    async safetyLoosen(text) {
      return (await load()).safetyLoosen(text);
    },
    async chatIntent(text) {
      return (await loadChat()).chatIntent(text);
    },
  };
}
