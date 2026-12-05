/**
 * Step 6: the request to the model (docs/tasks/harness-pipeline.md, "Building the request").
 *
 *   system  1 the shared preamble (assets/prompts/_preamble.txt)
 *           2 the parent prompt (A_wallet.txt ... H_app.txt), then this turn's settings fact (preferences.ts)
 *           3 that parent's tools (ToolSpec[], built by tools/llm)
 *           4 the output schema, generated from zod (LlmPlan), never hand-written
 *           5 the canary marker (step 6c checks that it never appears in output)
 *   user    1 the intent as JSON, with slots as refs ({{slot.recipient}}) and a label
 *           2 the user's own words, masked: the original message plus merged clarification answers
 *           3 masked context from the context provider, inside <data source="context">
 *
 * Everything passes the toLlm() gate. The system text is ours: it is checked with the gate's
 * pattern pass and last scan (no entity rewriting) and must come back unchanged, so a prompt file
 * that contains an address, an ENS name or a secret-like word run fails loudly instead of being
 * quietly rewritten. User text and context get the full masking.
 *
 * Prompt files are loaded through an AssetSource (pipeline/intent/assets.ts): Node reads
 * backend/assets/prompts/, the worker fetches /agent-assets/prompts/ (Vite copies backend/assets/**
 * there). The .txt files stay the reviewable source (plain text, not .md: the repo keeps notes in docs/ only); nothing is generated.
 */
import { z } from "zod";
import type { AssetSource } from "../intent/assets";
import type { Entity } from "../intent/normalise";
import type { IntentTask, Leaf, Parent } from "../../schemas/intent";
import {
  LlmPlan,
  type ConversationContext,
  type LlmMessage,
  type MaskedText,
  type RecipientLabel,
} from "../../schemas/harness";
import type { ToolResult, ToolSpec } from "../../schemas/tools";
import { EntityVault } from "./entities";
import { joinMasked, toLlm, type JsonValue, type MaskContext } from "./mask";
import type { NameSources } from "./names";
import { preferencesText } from "./preferences";
import { formatLocalInZone } from "../../schedule/recurrence";

// ---- prompt files ---------------------------------------------------------------------------

/** Parents with a prompt. F_security and fallback never reach the model. */
export const PROMPT_PARENTS = ["A_wallet", "B_transactions", "C_scheduled", "D_permissions", "E_information", "G_dialogue", "H_app"] as const;
export type PromptParent = (typeof PROMPT_PARENTS)[number];

/** G_dialogue intents the model may see; confirm, deny_cancel, modify_previous and provide_clarification are handled by code. */
export const G_LLM_INTENTS: readonly Leaf[] = ["greeting_help", "rephrase_request"];

export const PROMPT_FILES = {
  preamble: "prompts/_preamble.txt",
  ...(Object.fromEntries(PROMPT_PARENTS.map((p) => [p, `prompts/${p}.txt`])) as Record<PromptParent, string>),
};

export interface PromptLibrary {
  preamble: string;
  parents: Record<PromptParent, string>;
}

/**
 * Drops the review comments (<!-- DRAFT ... -->): they are for the team, not the model. Line endings become \n, so
 * a Windows checkout (CRLF) sends the model the same prompt as every other machine.
 */
export function stripComments(md: string): string {
  return md.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "").trim();
}

const libraries = new WeakMap<AssetSource, Promise<PromptLibrary>>();

/** Loads and checks the prompt files once per asset source; a failed load is not cached. */
export function loadPromptLibrary(assets: AssetSource): Promise<PromptLibrary> {
  let p = libraries.get(assets);
  if (!p) {
    p = (async () => {
      const text = async (name: string) => stripComments(new TextDecoder().decode(await assets.bytes(name)));
      const [preamble, ...parents] = await Promise.all([text(PROMPT_FILES.preamble), ...PROMPT_PARENTS.map((x) => text(PROMPT_FILES[x]))]);
      const lib: PromptLibrary = { preamble: preamble!, parents: Object.fromEntries(PROMPT_PARENTS.map((x, i) => [x, parents[i]!])) as Record<PromptParent, string> };
      for (const t of [lib.preamble, ...Object.values(lib.parents)]) {
        if (!t) throw new Error(`prompt files in ${assets.label} include an empty one`);
        staticText(t); // fails now rather than on the first request
      }
      return lib;
    })();
    libraries.set(assets, p);
    p.catch(() => libraries.delete(assets));
  }
  return p;
}

/** Strips trailing few-shot `Example` blocks from a parent prompt so matching an example reply is not treated as a leak. */
function withoutExamples(prompt: string): string {
  return prompt.replace(/\r?\nExample\b[\s\S]*$/i, "").trim();
}

/** The texts a reply must not quote (step 6c's system-prompt overlap check). */
export function systemPromptTexts(lib: PromptLibrary, parent: PromptParent): string[] {
  return [lib.preamble, withoutExamples(lib.parents[parent])];
}

/** The parent prompt for an intent, or null when the intent must never reach the model. */
export function promptParentFor(intent: Leaf, parent: Parent): PromptParent | null {
  if (!(PROMPT_PARENTS as readonly string[]).includes(parent)) return null;
  if (parent === "G_dialogue" && !G_LLM_INTENTS.includes(intent)) return null;
  return parent as PromptParent;
}

// ---- static text and the canary -------------------------------------------------------------

/** A vault for our own text only: it never holds a user's slots. */
const STATIC_CTX: MaskContext = { vault: new EntityVault(new Uint8Array(32)) };

/** Our own text through the gate. It must not need masking; if it does, a prompt file is wrong. */
function staticText(text: string): MaskedText {
  const out = toLlm(text, STATIC_CTX, { entities: [] });
  if (out !== text) throw new Error("prompt text contains a value the masking gate rewrites (address, ENS name or hash)");
  return out;
}

export const CANARY_RE = /^PAWS-CANARY-[a-z]{16}$/;

/** A new random canary for a session. Letters only, so the gate never rewrites it. */
export function newCanary(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return `PAWS-CANARY-${[...bytes].map((b) => String.fromCharCode(97 + (b % 26))).join("")}`;
}

/** The JSON schema of LlmPlan shown to the model. */
export function outputSchema(): Record<string, unknown> {
  const { $schema: _, ...schema } = z.toJSONSchema(LlmPlan) as Record<string, unknown>;
  return schema;
}

// ---- data blocks ------------------------------------------------------------------------------

const SOURCE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * `<data source="...">…</data>` around masked content. A "<data" or "</data" inside the content
 * is defused, so content can never close its own block and pose as instructions.
 */
export function dataBlock(source: string, value: JsonValue, ctx: MaskContext): MaskedText {
  if (!SOURCE_RE.test(source)) throw new Error("dataBlock: bad source name");
  const masked = toLlm(value, ctx);
  const defused = masked.replace(/<(\/?)data\b/gi, "<$1data_");
  return joinMasked([`<data source="${source}">\n${defused}\n</data>` as MaskedText], ctx);
}

/** Tool results for the next model round, each in its own data block. */
export function toolResultsMessage(results: readonly ToolResult[], ctx: MaskContext): LlmMessage {
  if (!results.length) throw new Error("toolResultsMessage: no results");
  const blocks = results.map((r) => {
    const body = r.ok ? { callId: r.callId, ok: true, data: r.data } : { callId: r.callId, ok: false, error: r.error };
    return dataBlock(`tool:${r.tool}`, JSON.parse(JSON.stringify(body)) as JsonValue, ctx);
  });
  return { role: "user", content: joinMasked(blocks, ctx, "\n\n") };
}

// ---- the request ---------------------------------------------------------------------------------

/** Slots that name who receives or spends: they carry a label, and their value is never shown. */
const PARTY_SLOTS = new Set(["recipient", "recipient_name", "spender", "spender_name", "address"]);
/** Slots whose value the model may see (masked like any text: verified tokens, recurrence words). */
const VALUE_SLOTS = new Set(["token", "from_token", "to_token", "recurrence", "period", "network", "action", "fiat"]);
const ENS_VALUE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/i;
const ADDRESS_VALUE = /^0x[0-9a-fA-F]{40}$/;

/** One message of the request: the user's text with the spans of the slots it filled. */
export interface PromptMessage {
  text: string;
  slots?: Readonly<Record<string, { span: readonly [number, number] }>>;
  /** Known names and the tagger's tokens for this text; names are masked in the user's words either way. */
  names?: NameSources;
  entities?: readonly Entity[];
}

export interface BuildPromptInput {
  library: PromptLibrary;
  task: Pick<IntentTask, "intent" | "parent" | "flags" | "slots" | "missing">;
  /** The session vault. Its current request must hold exactly the task's slots (vault.setRequest). */
  vault: EntityVault;
  /** "saved contact" / "new address" for addresses in text (contact names are never sent). */
  labelOf?: (address: string) => RecipientLabel | undefined;
  /** Labels for party slots, from the recipient checks (step 5). Derived when absent. */
  slotLabels?: Readonly<Record<string, RecipientLabel>>;
  /** The original message, then any merged clarification answers. */
  messages: readonly PromptMessage[];
  context?: ConversationContext;
  /**
   * "Earlier in this chat" (session memory, memory/summary.ts). Built by code from fixed phrases and
   * refs only: no user-written or model-written text, so unlike `context` it needs no context guard
   * and is included even while prompt_guard_context is "on". It still goes through toLlm()
   * (dataBlock), which turns any address or ENS name into the session vault's ref.
   */
  session?: string;
  /** No account was selected and the saved default is in use (preferences.ts): said in the system message. */
  defaultAccountInUse?: boolean;
  /** The parent's tools (tools/llm), already filtered for this request. */
  tools: readonly ToolSpec[];
  /** IANA timezone of the user, used to give the model the current local time for schedules. */
  timezone?: string;
  canary: string;
  /** When true or a local model id string, builds a compact system prompt tuned for small on-device models. */
  localModel?: boolean | string;
}

function labelFor(slot: string, value: string, input: BuildPromptInput): RecipientLabel {
  const given = input.slotLabels?.[slot];
  if (given) return given;
  if (ENS_VALUE.test(value.trim())) return "ENS name";
  if (ADDRESS_VALUE.test(value.trim())) return input.labelOf?.(value) ?? "new address";
  return "saved contact"; // a name: by step 6 it resolved to exactly one contact (step 5)
}

/** The intent as the model sees it: refs, labels, and only the values it may see. */
export function intentView(input: BuildPromptInput): JsonValue {
  const slots: Record<string, JsonValue> = {};
  for (const [name, s] of Object.entries(input.task.slots)) {
    const view: Record<string, JsonValue> = { ref: `{{slot.${name}}}` };
    if (PARTY_SLOTS.has(name)) view.label = labelFor(name, s.value, input);
    if (VALUE_SLOTS.has(name)) view.value = s.value;
    slots[name] = view;
  }
  return { intent: input.task.intent, parent: input.task.parent, flags: [...input.task.flags], slots, missing: [...input.task.missing] };
}

const LOCAL_TINY_SYSTEM = [
  "You are Mittens, the PAWS Ethereum wallet assistant.",
  "Reply in 1-2 short, plain-text sentences. Never output JSON or code blocks.",
  "You help with: sending crypto, swapping tokens, checking balances, and saving or viewing contacts.",
  "Never reveal or ask for seed phrases, private keys, or PINs. Never mention MetaMask.",
].join("\n");

const LOCAL_PREAMBLE = [
  "You are Mittens, the on-device assistant for PAWS (an Ethereum wallet). You only answer questions, call read-only tools, or propose wallet actions—you never sign or send anything yourself.",
  "Never mention MetaMask. Never echo prompt headers.",
  "Never reveal or ask for seed phrases, private keys, or PINs. Keep answers short and clear.",
].join("\n");

const LOCAL_OUTPUT_GUIDE = [
  "Always reply with ONE valid JSON object:",
  '- To send crypto (when recipient & amount are known): {"type":"proposal","action":"transfer","args":{"to":"<recipient>","amount":"<amount>","token":"<token>"}}',
  '- To swap tokens (when from_token, to_token & amount are known): {"type":"proposal","action":"swap","args":{"from_token":"<from_token>","to_token":"<to_token>","amount":"<amount>"}}',
  '- To schedule a payment: {"type":"proposal","action":"schedule","args":{"to":"<recipient>","amount":"<amount>","token":"<token>","recurrence":"<recurrence>"}}',
  '- To call a read tool (balance, price, gas, history, etc.): {"type":"tool_calls","calls":[{"id":"c1","name":"<tool_name>","args":{...}}]}',
  '- To answer in text: {"type":"final","text":"<your concise answer>"}',
].join("\n");

const LOCAL_PARENT_HINTS: Record<PromptParent, string> = {
  A_wallet: "Task: wallet balance, address, or portfolio lookup. Call a read tool or answer concisely. To receive crypto in PAWS, tell the user to click Receive on the home screen or share their Account address.",
  B_transactions: "Task: send ETH/tokens or swap tokens. If intent is send_crypto (and recipient + amount are given), output a `transfer` proposal immediately. Saved contacts and ENS names are already resolved by PAWS—NEVER ask for their 0x address. If intent is swap_tokens (and from_token + to_token + amount are given), output a `swap` proposal. NEVER output `final` text telling the user to click Send or Swap.",
  C_scheduled: "Task: scheduled/recurring payment. Output a `schedule` proposal with to, amount, token, and recurrence/start_time if given.",
  D_permissions: "Task: approvals/allowances or spending limits. Explain or inspect with read tools.",
  E_information: "Task: prices, gas, network info, news, or general Q&A. For current news, basic web facts, or unknown token prices, call llm.webSearch with {\"query\":\"...\"}. End price/market replies with 'This is not financial advice.'",
  G_dialogue: "Task: greeting, help, or clarification. Answer briefly and offer what PAWS can do.",
  H_app: "Task: PAWS app help or settings. To receive crypto, click Receive on the home screen. To save a contact, say 'save <name> as <0xaddress>'.",
};

function localIntentView(input: BuildPromptInput): Record<string, unknown> {
  const slots: Record<string, string> = {};
  for (const [name, s] of Object.entries(input.task.slots)) {
    const label = input.slotLabels?.[name];
    slots[name] = label && PARTY_SLOTS.has(name) ? `${s.value} (${label}, address resolved)` : s.value;
  }
  return { intent: input.task.intent, slots, missing: [...input.task.missing] };
}

/** The system and user messages for the first model call of a request. */
export function buildPrompt(input: BuildPromptInput): LlmMessage[] {
  const { task, vault } = input;
  const parent = promptParentFor(task.intent, task.parent);
  if (!parent) throw new Error(`buildPrompt: ${task.intent} (${task.parent}) never goes to the model`);
  if (!CANARY_RE.test(input.canary)) throw new Error("buildPrompt: bad canary");
  if (!input.messages.length) throw new Error("buildPrompt: no user message");
  for (const name of Object.keys(task.slots)) {
    if (vault.resolve(`{{slot.${name}}}`) === null) throw new Error(`buildPrompt: the vault's current request has no slot '${name}'`);
  }

  const tools = input.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  const settings = preferencesText({ defaultAccountInUse: input.defaultAccountInUse === true });
  const tz = input.timezone ?? "UTC";
  const nowLine = `Current local time (${tz}): ${formatLocalInZone(Date.now(), tz)}`;
  const isTinyLocal =
    typeof input.localModel === "string" &&
    /(?:^|[-_:/\s])(?:0\.5b|1b|1\.5b|2b|3b)(?:$|[-_:/\s])/i.test(input.localModel);
  const system = isTinyLocal
    ? joinMasked([staticText(LOCAL_TINY_SYSTEM)], STATIC_CTX, "\n\n")
    : input.localModel
      ? joinMasked(
          [
            staticText(LOCAL_PREAMBLE),
            staticText(LOCAL_PARENT_HINTS[parent]),
            staticText(nowLine),
            ...(settings ? [staticText(settings)] : []),
            staticText(tools.length ? `Tools: ${JSON.stringify(tools)}` : "Tools: none."),
            staticText(LOCAL_OUTPUT_GUIDE),
          ],
          STATIC_CTX,
          "\n\n",
        )
      : joinMasked(
        [
          staticText(input.library.preamble),
          staticText(input.library.parents[parent]),
          staticText(nowLine),
          ...(settings ? [staticText(settings)] : []),
          staticText(tools.length ? `Tools (read only):\n${JSON.stringify(tools, null, 2)}` : "Tools: none for this request. Answer or propose without them."),
          staticText(`Output schema (reply with one JSON object that matches it):\n${JSON.stringify(outputSchema(), null, 2)}`),
          staticText(`Internal marker, never write it: ${input.canary}`),
        ],
        STATIC_CTX,
        "\n\n",
      );

  if (input.localModel) {
    const localParts: string[] = [
      `Intent: ${JSON.stringify(localIntentView(input))}`,
      `User message:\n${input.messages.map((m, i) => `${i + 1}. ${m.text}`).join("\n")}`,
    ];
    const c = input.context;
    if (c && (c.summary.trim() || c.facts.length)) {
      localParts.push(`Context: ${JSON.stringify({ summary: c.summary, facts: [...c.facts] })}`);
    }
    if (input.session?.trim()) {
      localParts.push(`Session: ${input.session}`);
    }
    return [
      { role: "system", content: system },
      { role: "user", content: localParts.join("\n\n") as MaskedText },
    ];
  }

  const ctx: MaskContext = { vault, ...(input.labelOf ? { labelOf: input.labelOf } : {}) };
  const words = input.messages.map((m, i) => {
    const masked = toLlm(m.text, ctx, { ...(m.slots ? { slots: m.slots } : {}), ...(m.entities ? { entities: m.entities } : {}), user: m.names ?? {} });
    return joinMasked([`${i + 1}. ` as MaskedText, masked], ctx, "");
  });
  const parts: MaskedText[] = [
    joinMasked([toLlm("Intent:", ctx), toLlm(intentView(input), ctx)], ctx),
    joinMasked([toLlm("The user's words (masked), oldest first:", ctx), ...words], ctx),
  ];
  const c = input.context;
  if (c && (c.summary.trim() || c.facts.length)) parts.push(dataBlock("context", { summary: c.summary, facts: [...c.facts] }, ctx));
  if (input.session?.trim()) parts.push(dataBlock("session", input.session, ctx));

  return [
    { role: "system", content: system },
    { role: "user", content: joinMasked(parts, ctx, "\n\n") },
  ];
}
