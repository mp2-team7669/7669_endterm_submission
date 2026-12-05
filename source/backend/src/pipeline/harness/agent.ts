/**
 * The harness pipeline as an agent (docs/tasks/harness-pipeline.md WP2): what the worker hosts.
 * A new entry point next to createAgent(), which stays as it is.
 *
 * In the worker: configureIntent(urlAssetSource("/agent-assets"), { wasmPaths: "/ort/" }) first, then
 * createPipelineAgent({ platform, assets: urlAssetSource("/agent-assets") }). In Node: nodeAssetSource().
 */
import { MemoryContacts, type Contacts } from "../../contacts/types";
import type { Platform } from "../../platform/types";
import type { ContextProvider, HarnessResponse, LlmStatus, LlmTransport } from "../../schemas/harness";
import { classifyIntent, type AssetSource } from "../intent";
import { loadPromptLibrary } from "./buildPrompt";
import { NullContextProvider } from "./context";
import { SessionStore } from "./session";
import { runHarnessTurn } from "./turn";

export interface PipelineAgent {
  /** One message: `{ sessionId, messageId?, text, ctx? }`. Never throws. */
  handleMessage(message: unknown): Promise<HarnessResponse>;
  /** Bootstraps Tor and checks the models' attestation in the sidecar. Sends no prompt. */
  warm(): Promise<LlmStatus | null>;
}

export interface PipelineAgentOptions {
  platform: Platform;
  /** Where the prompts (assets/prompts) and the intent model are read from. */
  assets: AssetSource;
  /** DECISION(contacts-source): an empty in-memory address book until the encrypted store lands. */
  contacts?: Contacts;
  /** PLACEHOLDER(context-extractor): NullContextProvider by default. */
  context?: ContextProvider;
  /** IANA time zone of the user, for schedules. */
  timezone?: string;
  /** For tests: replaces Platform.llmRemote. */
  transport?: LlmTransport;
  sessions?: SessionStore;
  /** For tests: the LLM loop's backoff sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export function createPipelineAgent(opts: PipelineAgentOptions): PipelineAgent {
  const sessions = opts.sessions ?? new SessionStore();
  const deps = {
    platform: opts.platform,
    classify: (text: string) => classifyIntent(text, { assets: opts.assets }),
    sessions,
    contacts: opts.contacts ?? new MemoryContacts(),
    context: opts.context ?? new NullContextProvider(),
    prompts: () => loadPromptLibrary(opts.assets),
    ...(opts.transport ? { transport: opts.transport } : {}),
    ...(opts.timezone ? { timezone: opts.timezone } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
  };
  return {
    handleMessage: (message) => runHarnessTurn(deps, message),
    async warm() {
      return opts.platform.llmRemote ? opts.platform.llmRemote.warm().catch(() => null) : null;
    },
  };
}
