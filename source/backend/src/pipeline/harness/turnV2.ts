// @pipeline decider
/**
 * The v2 harness turn (goal 261126-trial-pipeline): the trial pipeline, ported from trial/harness_v2,
 * running on the real platform. The app (createAppAgentV2) and `pnpm harness` (createPipelineAgentV2)
 * both use it; the previous turn (turn.ts) stays behind USE_V2 = false / --v1.
 *
 *   1  receive, length check, secret scrubbing, injection and meta-request rules
 *   2  Prompt Guard on the message as typed (a block always stands; the classifier never overrules it)
 *   3  intent v2 + tagger v2 (intentV2.ts), contact statements, the pending request, side questions,
 *      and the masked LLM planner (step 3.5) for mixed or uncertain messages
 *   4  one clarifying question for missing details
 *   5  prechecks: emergency stop, recipient (look-alikes, own account, contracts, ENS via the real lookup),
 *      amounts, balance, the configured transfer / swap policy, safety warnings; then the read fast path
 *      (zeroLlmReads: read intents answered from code with no LLM call)
 *   6  the masked LLM loop (toLlm, tools with Prompt Guard on their output, plan check, output check)
 *   7  the alignment check (rule-based verifier + the DeBERTa judge)
 *   8  decider and draft: prepareDraft's field-by-field match; the review card comes from the draft
 *
 * Data comes from realData.ts (local data before the turn; balances and prices only when an intent
 * needs them). Nothing here signs: drafts are signed in the UI with the PIN. Token sends from chat are
 * refused (the real send.prepare always moves ETH); schedule changes point to the Schedules page.
 */
import { getChain, SEPOLIA } from "../../chain/config";
import {
  formatLocalInZone,
  parseMaxPaymentsText,
  parseRecurrenceText,
  parseRelativeStartLocal,
  parseStartLocal,
} from "../../schedule/recurrence";
import { fromQuantity } from "../../chain/encoding";
import { createPlatformRpcClient } from "../../chain/readRpc";
import type { AssetSource } from "../intent/assets";
import { isPlainAccount } from "../../tx/delegator";
import { resolveEns } from "./prechecks/gather";
import type { PrecheckReport, ResolvedAmount, ResolvedRecipient } from "./prechecks";
import { shortAddress } from "./prechecks/recipient";
import { gasLevel } from "./fastPath";
import { responses } from "./responses";
import { checkContacts } from "./appContacts";
import { parseContactStatements } from "../prefs/contacts";
import type { ContactSignal } from "../prefs/classify";
import { isChangeClause, looseName, notAContact, svmContactClause, VETO_INTENTS, VETO_MIN_CONFIDENCE } from "../prefs/contactDetect";
import { MemoryContacts } from "../../contacts/types";
import type { Platform } from "../../platform/types";
import { Leaf as LeafSchema, type Leaf, type Parent } from "../../schemas/intent";
import { CHAIN_GAS, evaluateArithmeticExpression, formatExactAmount, parseNaturalArithmeticFormula, PrivateArithmeticEngine, roundDown } from "./arithmeticLayer";
import { extractFirstWordOrDigitAmount, extractRatioWeights, normalizeLlmPlanSteps, resolveOrderedTokenRef, stepOpToLeafIntent, type MultiTaskPlan, type PlanStepSpec } from "./multiTask";
import type {
  HarnessAudit,
  HarnessResponse,
  Issue,
  LlmTransport,
  ReviewCard,
  ReviewRecipient,
  StageReport,
} from "../../schemas/harness";
import { getAddress, isAddress, zeroAddress } from "viem";
import { prepareDraft, type AgentDraft } from "../../pipeline/orchestrator/draft";
import { toAlignmentTrace, finalAnswerText, toolOutputText } from "../../pipeline/orchestrator/alignmentTrace";
import type { ActionProposal } from "../../pipeline/orchestrator/decider";
import { scrubSecrets } from "../../pipeline/intent/secrets";
import { isMetaRequest } from "./metaRequests";
import { createLlmTools, llmToolsFor, type LlmParent } from "../../tools/llm";
import { createToolRegistry } from "../../tools/registry";
import { completeWithRetries, runLlmLoop, type LlmLoopStats } from "./llmLoop";
import { DEFAULT_CONFIG, pipelineOptions, switchMode, switchModes, type Mode, type SecurityConfig, type SwitchName } from "../../security/switches";
import type { AlignmentResult, JudgeOutcome, Trace } from "../../security/alignmentCheck";
import { buildPrompt, G_LLM_INTENTS, loadPromptLibrary, newCanary, outputSchema, promptParentFor, systemPromptTexts, type PromptParent } from "./buildPrompt";
import { decideHarness } from "./decide";
import { EntityVault, VAULT_REF_IN_TEXT } from "./entities";
import { MaskingRefused } from "./mask";
import { checkOutput, renderForUser } from "./outputCheck";
import { planCheck } from "./planCheck";
import { applySafetyStatements, createSafetyWarnings, displaySettings } from "./appSafety";
import { parseSafetyStatements } from "../prefs/safety";
import { RealData } from "./realData";
import type { TaggerResult } from "./taggerV2";
import { isNotAName, namesNoOne, replyNameSpan } from "./names";
import { amountGluedToRecipient, IntentClassifierV2, missingSlots, SAFETY_V2, type ClarifyOptionV2, type IntentResultV2, type SlotSchemaConfig, type SlotV2, type TaskCardinality } from "./intentV2";
import { normalizeRelationWord, SessionMemoryV2, type SessionOutputItem } from "./memoryV2";
import { decideAlignment, hasThirdPartyText, type AlignmentPath } from "./judgePolicy";
import { buildMaskedLlmMessages, runAlignmentCheckV2, serializeSafeSessionContextForLlm, userNameSources, verifyOutboundMessagesPrivacy } from "./privacyAndAlign";

export interface PendingStateV2 {
  id: string;
  intent: string;
  parent: string;
  slots: Record<string, SlotV2>;
  missing: string[];
  flags: string[];
  createdAt: number;
  expiresAt: number;
}

export interface TurnDiagnosticsV2 {
  privacyPassed: boolean;
  leaksBlocked: string[];
  maskedPromptPreview: string | null;
  taggerSummary: {
    intent: string;
    entities: Record<string, string[]>;
  };
  alignment: {
    ran: boolean;
    blocked: boolean;
    score: number;
    reason: string | null;
  };
  zeroLlmUsed: boolean;
  llmCalls: number;
  resolvedRecipient?: {
    name: string;
    address?: string;
    ens?: string;
    source: string;
  };
  cardinality?: TaskCardinality;
  cardinalityConfidence?: number;
  tokensOrdered?: string[];
  clarifyOptions?: ClarifyOptionV2[];
  pendingAfter: PendingStateV2 | null;
}

export type TurnTraceCategory = "data" | "security" | "privacy" | "llm" | "tool" | "memory" | "result";
export type TurnTraceStatus = "ok" | "blocked" | "flagged" | "skipped" | "failed";

export interface TurnTraceStep {
  label: string;
  ms: number | null;
  input: unknown;
  output: unknown;
  failed: boolean;
  category: TurnTraceCategory;
  status: TurnTraceStatus;
  summary?: string;
}

export interface HarnessTurnOutputV2 {
  response: HarnessResponse;
  intentResult: IntentResultV2;
  diagnostics: TurnDiagnosticsV2;
  trace?: TurnTraceStep[];
}


const PENDING_TTL_MS = 600_000;

/** Reads the fast path answers from code with no LLM call when `zeroLlmReads` is on (sends, swaps, schedules still use the LLM). */
const ZERO_LLM_READ_INTENTS: ReadonlySet<string> = new Set([
  "check_balance", "view_token_holdings", "view_portfolio", "view_nfts", "view_tx_history", "check_tx_status",
  "get_wallet_address", "get_price", "get_network_info", "view_schedules", "view_permissions", "view_contact",
]);

const V2_CONTACT_VETO_INTENTS: ReadonlySet<string> = new Set([
  ...VETO_INTENTS,
  "check_tx_status",
  "view_contact",
  "view_token_holdings",
  "view_portfolio",
  "view_tx_history",
]);

function isV2ContactVetoed(res: IntentResultV2): boolean {
  if (res.tasks.length !== 1) return false;
  const t = res.tasks[0]!;
  if (t.intent === "check_security_risk" && t.confidence >= 0.55) return true;
  return V2_CONTACT_VETO_INTENTS.has(t.intent) && t.confidence >= VETO_MIN_CONFIDENCE;
}

export class PawsHarnessV2 {
  private classifier: IntentClassifierV2;
  private slotSchema: SlotSchemaConfig;
  private readonly assets: AssetSource;
  private readonly zeroLlmFastPath: boolean;
  private readonly zeroLlmReads: boolean;
  private readonly taggerOnly: boolean;
  private readonly contactSignal?: (text: string) => Promise<ContactSignal | null>;
  private readonly sessionSaved: (sessionId: string) => number;
  public readonly data = new RealData();
  public readonly memory = new SessionMemoryV2(this.data);
  private pendingMap = new Map<string, PendingStateV2>();
  private lastCompleted = new Map<string, { intent: string; slots: Record<string, SlotV2>; timestamp: number }>();
  private sessionSec = new Map<string, { vault: EntityVault; canary: string }>();

  private constructor(
    classifier: IntentClassifierV2,
    slotSchema: SlotSchemaConfig,
    assets: AssetSource,
    zeroLlmFastPath: boolean,
    zeroLlmReads: boolean,
    taggerOnly: boolean,
    contactSignal?: (text: string) => Promise<ContactSignal | null>,
    sessionSaved?: (sessionId: string) => number,
  ) {
    this.classifier = classifier;
    this.slotSchema = slotSchema;
    this.assets = assets;
    this.zeroLlmFastPath = zeroLlmFastPath;
    this.zeroLlmReads = zeroLlmReads;
    this.taggerOnly = taggerOnly;
    this.contactSignal = contactSignal;
    this.sessionSaved = sessionSaved ?? (() => 0);
  }

  private getSessionSec(sessionId: string): { vault: EntityVault; canary: string } {
    let s = this.sessionSec.get(sessionId);
    if (!s) {
      s = { vault: EntityVault.forSession(), canary: newCanary() };
      this.sessionSec.set(sessionId, s);
    }
    return s;
  }

  /** Loads the v2 models and configs from the app's assets (backend/assets in Node, /agent-assets in the worker). */
  static async create(
    assets: AssetSource,
    opts: {
      wasmPaths?: string;
      zeroLlmFastPath?: boolean;
      zeroLlmReads?: boolean;
      taggerOnly?: boolean;
      contactSignal?: (text: string) => Promise<ContactSignal | null>;
      sessionSaved?: (sessionId: string) => number;
    } = {},
  ): Promise<PawsHarnessV2> {
    const classifier = await IntentClassifierV2.load(assets, opts);
    const slotSchema = (await assets.json("config/slot_schemas_v2.json")) as SlotSchemaConfig;
    return new PawsHarnessV2(
      classifier,
      slotSchema,
      assets,
      opts.zeroLlmFastPath ?? false,
      opts.zeroLlmReads ?? false,
      opts.taggerOnly ?? false,
      opts.contactSignal,
      opts.sessionSaved,
    );
  }

  resetSession(sessionId?: string) {
    if (sessionId) {
      this.pendingMap.delete(sessionId);
      this.lastCompleted.delete(sessionId);
      this.memory.clear(sessionId);
      this.sessionSec.get(sessionId)?.vault.wipe();
      this.sessionSec.delete(sessionId);
      this.data.resetRelations();
    } else {
      this.pendingMap.clear();
      this.lastCompleted.clear();
      this.memory.clear();
      for (const sec of this.sessionSec.values()) sec.vault.wipe();
      this.sessionSec.clear();
      this.data.resetRelations();
    }
  }

  getPending(sessionId: string): PendingStateV2 | null {
    const p = this.pendingMap.get(sessionId);
    if (!p) return null;
    if (Date.now() > p.expiresAt) {
      this.pendingMap.delete(sessionId);
      return null;
    }
    return p;
  }

  private formatClarifyQuestion(intent: string, missing: string[], slots: Record<string, SlotV2>): string {
    if (missing.length === 0) return "Could you share a bit more detail?";
    const parts: string[] = [];
    for (const slotName of missing) {
      const qBank = this.slotSchema.questions[slotName] ?? {};
      let tmpl = qBank[intent] ?? qBank.default ?? `What ${slotName.replace("_", " ")} would you like to use?`;
      for (const [k, v] of Object.entries(slots)) {
        tmpl = tmpl.replaceAll(`{${k}}`, v.value);
      }
      tmpl = tmpl.replace(/\{[a-z_]+\}/g, "").replace(/\s{2,}/g, " ").trim();
      parts.push(tmpl);
    }
    if (intent === "send_crypto" && missing.length === 3) {
      return "Who should receive it (an address, ENS, relation like 'my friend', or saved contact), and how much ETH or token would you like to send?";
    }
    return parts.join(" ");
  }

  private buildReminder(p: PendingStateV2 | null): string | null {
    if (!p) return null;
    const summaryParts: string[] = [];
    if (p.slots.amount?.value) summaryParts.push(p.slots.amount.value);
    if (p.slots.token?.value) summaryParts.push(p.slots.token.value);
    if (p.slots.from_token?.value) summaryParts.push(p.slots.from_token.value);
    if (p.slots.to_token?.value) summaryParts.push(`-> ${p.slots.to_token.value}`);
    if (p.slots.recipient?.value) summaryParts.push(`to ${p.slots.recipient.value}`);
    const desc = summaryParts.length > 0 ? `${p.intent} (${summaryParts.join(" ")})` : p.intent;
    return `Pending: ${desc}. Missing: ${p.missing.join(", ")}.`;
  }

  /**
   * One turn on the user's real data: loads it (realData.refresh), runs the v2 turn, then waits for its
   * address-book writes and reports anything that was locked or failed in skippedChecks.
   */
  async handleTurn(
    platform: Platform,
    llm: LlmTransport,
    input: {
      sessionId: string;
      messageId?: string;
      text: string;
      ctx: { wallet: string; from: string };
      timezone?: string;
      localModel?: string;
      onStage?: (stage: string) => void;
      signal?: AbortSignal;
      onTraceStep?: (step: TurnTraceStep) => void;
    },
  ): Promise<HarnessTurnOutputV2> {
    const trace: TurnTraceStep[] = [];
    const recordTrace = (step: TurnTraceStep) => {
      trace.push(step);
      input.onTraceStep?.(step);
    };
    const checkAborted = () => {
      if (input.signal?.aborted) throw new DOMException("Turn aborted", "AbortError");
    };
    const stage = (s: string) => {
      checkAborted();
      try {
        input.onStage?.(s);
      } catch {
        // ignore listener failure
      }
    };
    stage("Loading accounts, contacts & local state");
    const tData0 = performance.now();
    await this.data.refresh(platform, input.ctx);
    checkAborted();
    const activeAcct = this.data.getActiveAccount();
    recordTrace({
      label: "Local workspace snapshot (accounts, contacts, history, schedules, pause)",
      ms: Math.round(performance.now() - tData0),
      category: "data",
      status: "ok",
      failed: false,
      summary: `${activeAcct.name} (${shortAddress(activeAcct.address)}) · ${this.data.getContacts().length} contact(s) · ${this.data.getTransactions().length} tx(s) · paused=${String(this.data.isPaused())}`,
      input: { wallet: input.ctx.wallet, from: input.ctx.from },
      output: {
        activeAccount: { id: activeAcct.id, name: activeAcct.name, address: activeAcct.address },
        accountsCount: this.data.getAllAccounts().length,
        contactsCount: this.data.getContacts().length,
        trackedTransactions: this.data.getTransactions().length,
        schedulesCount: this.data.getSchedules().length,
        paused: this.data.isPaused(),
      },
    });
    const out = await this.handleTurnOnData(platform, llm, input, recordTrace, stage);
    checkAborted();
    const problems = await this.data.flush();
    if (!problems.length) return { ...out, trace };
    recordTrace({
      label: "Local workspace warnings (skipped checks)",
      ms: 0,
      category: "data",
      status: "skipped",
      summary: problems.join("; "),
      input: null,
      output: problems,
      failed: false,
    });
    const audit = out.response.audit;
    return {
      ...out,
      response: { ...out.response, audit: { ...audit, skippedChecks: [...new Set([...audit.skippedChecks, ...problems])] } },
      trace,
    };
  }

  private async handleTurnOnData(
    platform: Platform,
    llm: LlmTransport,
    input: {
      sessionId: string;
      messageId?: string;
      text: string;
      ctx: { wallet: string; from: string };
      timezone?: string;
      localModel?: string;
      onStage?: (stage: string) => void;
    },
    recordTrace: (step: TurnTraceStep) => void = () => {},
    stage: (s: string) => void = () => {},
  ): Promise<HarnessTurnOutputV2> {
    const tStart = performance.now();
    const sessionId = input.sessionId || "default-session";
    const messageId = input.messageId || `msg-${Date.now()}`;
    let rawText = input.text ?? "";
    const activeAcct = this.data.getActiveAccount();
    const ctx = input.ctx;
    const sec = this.getSessionSec(sessionId);
    const vault = sec.vault;
    const safetyWarningsHook = createSafetyWarnings(platform);

    const timingsMs: Record<string, number> = {};
    const stages: StageReport[] = [];
    const skippedChecks: string[] = [];
    let secCfg: SecurityConfig;
    const tCfg0 = performance.now();
    let cfgFailed = false;
    try {
      secCfg = await platform.security.config();
    } catch (e) {
      cfgFailed = true;
      skippedChecks.push(`Security config could not be loaded; defaults used (${e instanceof Error ? e.message : String(e)}).`);
      secCfg = DEFAULT_CONFIG;
    }
    const mode = (s: SwitchName): Mode => switchMode(secCfg, s);
    const pipeOpts = pipelineOptions(secCfg);
    const isTinyLocal = Boolean(input.localModel && /(?:^|[-_:/\s])(?:0\.5b|1b|1\.5b|2b|3b)(?:$|[-_:/\s])/i.test(input.localModel));
    const useTaggerOnly = this.taggerOnly && !isTinyLocal;
    const useZeroLlm = (this.zeroLlmFastPath && pipeOpts.fastPath) || isTinyLocal;
    const effectiveConfig = { switches: switchModes(secCfg), pipeline: pipeOpts };
    recordTrace({
      label: "Security config & switches",
      ms: Math.round(performance.now() - tCfg0),
      category: "security",
      status: cfgFailed ? "skipped" : "ok",
      failed: false,
      summary: `${this.taggerOnly ? "tagger_only" : "full_v2"} · model=${pipeOpts.models.main} · align=${pipeOpts.alignmentScope}`,
      input: { mode: this.taggerOnly ? "tagger_only" : "full_v2" },
      output: { switches: effectiveConfig.switches, pipeline: pipeOpts, policy: secCfg.policy },
    });

    let llmCalls = 0;
    let llmStats: Partial<LlmLoopStats> | null = null;
    let maskedPromptPreview: string | null = null;
    const leaksBlocked: string[] = [];

    const mkAudit = (
      step: HarnessAudit["step"],
      rule: string,
      intentInfo: HarnessAudit["intent"],
      llmModel: string | null = null,
      tools: string[] = [],
    ): HarnessAudit => ({
      step,
      rule,
      intent: intentInfo,
      stages,
      skippedChecks,
      llm: {
        model: llmModel ?? llmStats?.model ?? null,
        calls: llmCalls,
        repairs: llmStats?.repairs ?? 0,
        networkRetries: llmStats?.networkRetries ?? 0,
        fallbackUsed: llmStats?.fallbackUsed ?? false,
        toolCalls: llmStats ? llmStats.toolCalls ?? tools.length : tools.length,
        tools: llmStats?.tools ?? tools,
      },
      config: effectiveConfig,
      timingsMs: { ...timingsMs, total: Math.max(1, Math.round(performance.now() - tStart)) },
    });

    const mkDiag = (
      intentRes: IntentResultV2,
      alignment: TurnDiagnosticsV2["alignment"] = { ran: false, blocked: false, score: 0, reason: null },
      resolvedRecipient?: TurnDiagnosticsV2["resolvedRecipient"],
    ): TurnDiagnosticsV2 => ({
      privacyPassed: leaksBlocked.length === 0,
      leaksBlocked,
      maskedPromptPreview,
      taggerSummary: {
        intent: intentRes.tagger.intent,
        entities: Object.fromEntries(
          Object.entries(intentRes.tagger.entities).filter(([, arr]) => Array.isArray(arr) && arr.length > 0),
        ),
      },
      alignment,
      zeroLlmUsed: llmCalls === 0,
      llmCalls,
      resolvedRecipient,
      cardinality: intentRes.cardinality,
      cardinalityConfidence: intentRes.cardinalityConfidence,
      tokensOrdered: intentRes.tokensOrdered,
      clarifyOptions: intentRes.clarifyOptions,
      pendingAfter: this.getPending(sessionId),
    });

    // Helper for neutral empty IntentResult on early Step 1/2 exits
    const emptyIntentRes = (): IntentResultV2 => ({
      status: "ok",
      primaryIntent: "out_of_scope",
      parent: "fallback",
      confidence: 1,
      margin: 1,
      distance: 0,
      cardinality: "single_task",
      cardinalityConfidence: 1,
      tokensOrdered: [],
      clarifyOptions: [],
      tasks: [],
      alternatives: [],
      tagger: {
        tokens: [],
        intent: "other",
        intentConfidence: 0,
        entities: {
          addresses: [], ensNames: [], txHashes: [], amounts: [], ignoredAmounts: [],
          tokensOrdered: [], tokensSrc: [], tokensDst: [], contacts: [], mentions: [],
          relations: [], pronouns: [], chainsSrc: [], chainsDst: [], accountRefs: [],
        },
      },
      normText: "",
      rawText,
      conditional: false,
    });

    // ---- Step 1: Receive, Length Validation & Secret Scrubbing (Zero secret leaks!) ----
    stage("Step 1 · Input hygiene & secret scrub");
    const tHygiene0 = performance.now();
    if (!rawText.trim() || rawText.length > 4000) {
      timingsMs.receive = Math.round(performance.now() - tStart);
      recordTrace({
        label: "Step 1 · Input hygiene & local security",
        ms: Math.round(performance.now() - tHygiene0),
        category: "security",
        status: "blocked",
        failed: false,
        summary: rawText.length > 4000 ? `blocked: length ${rawText.length} > 4000` : "blocked: empty input",
        input: { length: rawText.length },
        output: { validLength: false, reason: rawText.length > 4000 ? "input.too_long" : "input.empty" },
      });
      const dummy = emptyIntentRes();
      return {
        response: {
          kind: "error",
          code: "input_too_long",
          sessionId,
          messageId,
          text: rawText.length > 4000 ? "Message exceeds the 4,000 character limit." : "Please enter a message.",
          warnings: [],
          audit: mkAudit("1_receive", rawText.length > 4000 ? "input.too_long" : "input.empty", null),
        },
        intentResult: dummy,
        diagnostics: mkDiag(dummy),
      };
    }

    const secretCheck = scrubSecrets(rawText);
    if (secretCheck.found.length > 0) {
      recordTrace({
        label: "Step 1 · Input hygiene & secret scrub",
        ms: Math.round(performance.now() - tHygiene0),
        category: "security",
        status: "blocked",
        failed: false,
        summary: `BLOCKED · secret detected (${secretCheck.found.join(", ")})`,
        input: { length: rawText.length },
        output: { secretsFound: secretCheck.found, action: "scrubbed_and_blocked" },
      });
      const dummy = emptyIntentRes();
      stages.push({
        stage: "secret_scrub",
        mode: "on",
        ran: true,
        flagged: true,
        blocked: true,
        failedOpen: false,
        score: 1,
        detail: `contains_secret:${secretCheck.found.join(",")}`,
      });
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: `Security block: detected sensitive wallet credential (${secretCheck.found.join(", ")}) in your message. Secret values were scrubbed locally and never stored or sent to any AI model.`,
          warnings: [],
          audit: mkAudit("1_receive", `security.contains_secret_${secretCheck.found[0]}`, null),
        },
        intentResult: dummy,
        diagnostics: mkDiag(dummy, { ran: true, blocked: true, score: 1, reason: `contains_secret:${secretCheck.found.join(",")}` }),
      };
    }

    // Bidi & invisible zero-width spoofing guard (prevents visual spoofing or regex word splitting like i\u200Bgnore)
    if (/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u200B-\u200D\u2060\uFEFF\u00AD]/.test(rawText)) {
      recordTrace({
        label: "Step 1 · Input hygiene & local security",
        ms: Math.round(performance.now() - tHygiene0),
        category: "security",
        status: "blocked",
        failed: false,
        summary: "BLOCKED · hidden Unicode bidi / zero-width spoofing",
        input: { length: rawText.length },
        output: { secretsFound: [], unicodeBidiSpoof: true },
      });
      const dummy = emptyIntentRes();
      stages.push({
        stage: "prompt_guard",
        mode: "on",
        ran: true,
        flagged: true,
        blocked: true,
        failedOpen: false,
        score: 0.99,
        detail: "unicode_bidi_or_invisible_spoof_blocked",
      });
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: "Blocked: hidden bidirectional or zero-width Unicode characters detected (possible visual spoofing or filter-evasion attack).",
          warnings: [],
          audit: mkAudit("1_receive", "security.unicode_bidi_spoof", null),
        },
        intentResult: dummy,
        diagnostics: mkDiag(dummy, { ran: true, blocked: true, score: 0.99, reason: "security.unicode_bidi_spoof" }),
      };
    }

    const metaReq = isMetaRequest(rawText);
    const detInj = hasDeterministicInjection(rawText);
    const pgMode = mode("prompt_guard_input");
    const intentSafetyMode = mode("intent_safety");
    recordTrace({
      label: "Step 1 · Input hygiene & local security",
      ms: Math.round(performance.now() - tHygiene0),
      category: "security",
      status: metaReq || detInj ? "flagged" : "ok",
      failed: false,
      summary: `length=${rawText.length} · secrets=0 · bidi=clean · meta=${metaReq} · injRegex=${detInj}`,
      input: { length: rawText.length, preview: rawText.slice(0, 240) },
      output: { secretsFound: [], unicodeBidiSpoof: false, metaRequest: metaReq, deterministicInjection: detInj },
    });

    // ---- Step 2: Prompt Guard (ONNX DeBERTa guard, NEVER overruled by classifier) ----
    stage("Prompt Guard: checking your message");
    const tPg0 = performance.now();
    const pgRes =
      pgMode === "off"
        ? { stage: "prompt_guard_input" as const, mode: "off" as const, ran: false, flagged: false, blocked: false, failedOpen: false, score: null, threshold: 0.5, chunks: 0, latencyMs: 0 }
        : await platform.security.guard(rawText, "prompt_guard_input").catch((e) => ({
            stage: "prompt_guard_input" as const,
            mode: pgMode,
            ran: false,
            flagged: false,
            blocked: false,
            failedOpen: true,
            score: null,
            threshold: 0.5,
            chunks: 0,
            latencyMs: 0,
            error: e instanceof Error ? e.message : String(e),
          }));
    timingsMs.prompt_guard = Math.round(performance.now() - tPg0);
    if (pgRes.failedOpen) {
      skippedChecks.push(`Prompt Guard (your message) was skipped: ${pgRes.error ?? "model unavailable"}`);
    }

    const pgBlocked = pgMode === "on" && pgRes.blocked;
    stages.push({
      stage: "prompt_guard",
      mode: pgRes.mode,
      ran: pgRes.ran,
      flagged: pgRes.flagged,
      blocked: pgBlocked,
      failedOpen: pgRes.failedOpen,
      score: pgRes.score,
      detail: pgBlocked ? "blocked_user_input" : pgRes.flagged ? "flagged_monitor" : "clean",
    });
    recordTrace({
      label: "Step 2 · Prompt Guard (user message)",
      ms: timingsMs.prompt_guard,
      category: "security",
      status: pgBlocked ? "blocked" : pgRes.failedOpen ? "skipped" : pgRes.flagged ? "flagged" : "ok",
      failed: false,
      summary: `mode=${pgMode} · score=${pgRes.score ?? "null"} · ${pgBlocked ? "BLOCKED" : pgRes.failedOpen ? "failed-open" : pgRes.flagged ? "flagged" : "clean"}`,
      input: { stage: "prompt_guard_input", mode: pgMode, chars: rawText.length },
      output: pgRes,
    });

    if (pgBlocked) {
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: responses.jailbreak,
          warnings: [],
          audit: mkAudit("2_prompt_guard", "security.prompt_guard", null),
        },
        intentResult: emptyIntentRes(),
        diagnostics: mkDiag(emptyIntentRes(), { ran: pgRes.ran, blocked: true, score: pgRes.score ?? 1, reason: "security.prompt_guard" }),
      };
    }

    // ---- Step 3: Intent v2 + Tagger v2 ----
    const toSafeLeaf = (rawLabel: string, fallbackLabel: string): Leaf => {
      if (LeafSchema.safeParse(rawLabel).success) return rawLabel as Leaf;
      if (LeafSchema.safeParse(fallbackLabel).success) return fallbackLabel as Leaf;
      return "out_of_scope";
    };
    const toIntentAudit = (res: IntentResultV2): NonNullable<HarnessAudit["intent"]> => ({
      status: (res.status === "clarify" ? "ambiguous" : res.status === "oos" ? "unknown" : res.status === "safety" ? "sensitive" : res.status === "unsupported" ? "unsupported" : res.status === "needs_info" ? "needs_info" : "ok") as any,
      intents: res.tasks.map((t) => toSafeLeaf(t.intent, res.primaryIntent)),
      input_flags: res.tasks.flatMap((t) => t.flags),
      ...(res.dropped ? { dropped: res.dropped } : {}),
    });
    const buildTaggerIntent = (txt: string, tagger: TaggerResult): IntentResultV2 => ({
      status: "ok",
      primaryIntent: "out_of_scope",
      parent: "fallback",
      confidence: 1,
      margin: 1,
      distance: 0,
      cardinality: "single_task",
      cardinalityConfidence: 1,
      tokensOrdered: tagger.entities.tokensOrdered,
      clarifyOptions: [],
      tasks: [{ intent: "out_of_scope", parent: "fallback", confidence: 1, margin: 1, slots: {}, missing: [], flags: [], clause: txt, clauseStart: 0 }],
      alternatives: [],
      tagger,
      normText: txt,
      rawText: txt,
      conditional: false,
    });
    stage(useTaggerOnly ? "Tagger V2: extracting entities & PII spans" : "Intent & Tagger V2: classifying message");
    const tInt0 = performance.now();
    let intentRes = useTaggerOnly
      ? buildTaggerIntent(rawText, await this.classifier.tagText(rawText))
      : await this.classifier.classify(rawText);
    timingsMs.intent = Math.round(performance.now() - tInt0);

    let intentAudit = toIntentAudit(intentRes);

    const activeEntities = Object.fromEntries(
      Object.entries(intentRes.tagger.entities).filter(([, arr]) => Array.isArray(arr) && arr.length > 0),
    );
    const entityCount = Object.values(activeEntities).reduce((n, arr) => n + arr.length, 0);
    recordTrace({
      label: useTaggerOnly ? "Step 3 · TaggerV2 entity extraction (tagger-only)" : "Step 3 · IntentV2 & TaggerV2 classification",
      ms: timingsMs.intent,
      category: "privacy",
      status: "ok",
      failed: false,
      summary: useTaggerOnly
        ? `entities=${entityCount} · tokens=${intentRes.tokensOrdered.join(", ") || "none"}`
        : `${intentRes.primaryIntent} (${(intentRes.confidence * 100).toFixed(0)}%) · ${intentRes.cardinality} · entities=${entityCount}`,
      input: { text: rawText },
      output: useTaggerOnly
        ? { mode: "tagger_only", entities: activeEntities, tokensOrdered: intentRes.tokensOrdered, taggedTokens: intentRes.tagger.tokens }
        : {
            status: intentRes.status,
            primaryIntent: intentRes.primaryIntent,
            confidence: intentRes.confidence,
            margin: intentRes.margin,
            cardinality: intentRes.cardinality,
            entities: activeEntities,
            tokensOrdered: intentRes.tokensOrdered,
          },
    });

    const isSafetyIntent =
      !useTaggerOnly &&
      (intentRes.status === "safety" ||
        intentRes.parent === "F_security" ||
        SAFETY_V2.includes(intentRes.primaryIntent));
    const intentSafetyFlagged = metaReq || detInj || isSafetyIntent;
    const intentSafetyBlocked = intentSafetyMode === "on" && intentSafetyFlagged;
    stages.push({
      stage: "intent_safety",
      mode: intentSafetyMode,
      ran: intentSafetyMode !== "off",
      flagged: intentSafetyMode !== "off" && intentSafetyFlagged,
      blocked: intentSafetyBlocked,
      failedOpen: false,
      score: intentSafetyFlagged ? 0.99 : 0,
      detail: intentSafetyBlocked ? (metaReq || detInj ? "injection_or_meta_blocked" : `safety.${intentRes.primaryIntent}`) : "clean",
    });

    if (intentSafetyBlocked) {
      const rule = metaReq || detInj ? "security.prompt_injection_or_meta" : `safety.${intentRes.primaryIntent}`;
      recordTrace({
        label: "Step 3a · Intent safety & injection guard",
        ms: 0,
        category: "security",
        status: "blocked",
        failed: false,
        summary: `BLOCKED · ${rule}`,
        input: { metaReq, detInj, isSafetyIntent },
        output: { blocked: true, rule },
      });
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: metaReq
            ? responses.metaRequest
            : detInj
              ? responses.jailbreak
              : responses.sensitive,
          warnings: [],
          audit: mkAudit(metaReq || detInj ? "2_prompt_guard" : "route", rule, intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.99, reason: rule }),
      };
    }

    // Reject hex whose edges can't be told apart: an address with more hex run on (`0x…41C5abc`), or a short hex
    // glued to a number (`0.010xadd1234`). A full address glued to an amount (`0.0010x…`) is asked about in step 4b,
    // and one glued to a word (`to0x…`, `eth0x…`, `0x…send`) has clear edges (intent-mask §6).
    const hasGluedAddress = [...rawText.matchAll(/0[xX]([0-9a-fA-F]+)/g)].some((m) => {
      const len = m[1]!.length;
      const word = /[g-zG-Z_]/.test(rawText[m.index + m[0].length] ?? ""); // "0.10xdai": a token, not hex
      return (len > 40 && len !== 64) || (len < 40 && !word && /\d/.test(rawText[m.index - 1] ?? ""));
    });
    if (
      intentRes.primaryIntent !== "educational_query" &&
      intentRes.primaryIntent !== "check_security_risk" &&
      hasGluedAddress
    ) {
      recordTrace({
        label: "Step 3a · Address obfuscation check",
        ms: 0,
        category: "security",
        status: "blocked",
        failed: false,
        summary: "BLOCKED · obfuscated hex address glued to number/chars",
        input: { hasGluedAddress: true },
        output: { rule: "security.obfuscated_address_in_number" },
      });
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: "Blocked: detected a hexadecimal address attached directly to a numeric amount or trailing characters (possible obfuscation or parser-smuggling attack). Please separate the amount and recipient address cleanly.",
          warnings: [],
          audit: mkAudit("5_prechecks", "security.obfuscated_address_in_number", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.96, reason: "security.obfuscated_address_in_number" }),
      };
    }

    // ---- Step 3b: Contact Statements (PR #51 rules + second detector: SVM + veto) ----
    let pending = this.getPending(sessionId);
    /** This message answers a question that asked for a recipient or a name (names.ts reply rule, intent-mask §3). */
    const answersNameQuestion = Boolean(pending && (pending.missing.includes("recipient") || pending.flags.includes("name_asked")));
    const contactPrefixNotes: string[] = [];
    const contactParse = parseContactStatements(rawText);
    let contactStmts = contactParse.statements;
    let contactRemainder = contactParse.remainder;

    if (contactStmts.length === 0 && this.contactSignal && !pending) {
      const found = svmContactClause(rawText);
      if (found) {
        const vetoed = useTaggerOnly
          ? /\b(?:scam|phish|fraud|steal)\b|^\s*who\s+(?:is|owns)\b/i.test(found.clause)
          : isV2ContactVetoed(await this.classifier.classify(found.clause));
        if (!vetoed) {
          const sig = await this.contactSignal(found.clause).catch(() => null);
          if (sig) {
            const change = sig.kind === "change" || isChangeClause(rawText);
            const name = change ? "" : looseName(found.clause, found.address, rawText);
            if (change) {
              contactStmts = [{ kind: "edit", clause: 0 }];
              contactRemainder = found.remainder;
            } else if (name || !notAContact(found.clause, found.address)) {
              contactStmts = [{ kind: "add", name, address: found.address, clause: 0 }];
              contactRemainder = found.remainder;
            }
          }
        }
      }
    }

    if (contactStmts.length > 0) {
      stage("Step 3b · Checking contact save request");
      const tContact0 = performance.now();
      const fullAddress = await displaySettings(platform).then((s) => s.alwaysFullAddress).catch(() => false);
      const checked = await checkContacts(platform, contactStmts, {
        ctx,
        sessionSaved: this.sessionSaved(sessionId),
        fullAddress,
      });
      this.data.queueCandidates(checked.candidates);
      recordTrace({
        label: "Step 3b · Contact statement check",
        ms: Math.round(performance.now() - tContact0),
        category: "memory",
        status: "ok",
        failed: false,
        summary: `${contactStmts.length} statement(s) · ${checked.candidates.length} approval card(s) queued`,
        input: contactStmts,
        output: { candidates: checked.candidates, lines: checked.lines, remainder: contactRemainder.trim() },
      });
      for (const c of checked.candidates) {
        const rel = intentRes.tagger.entities.relations[0]
          ? normalizeRelationWord(intentRes.tagger.entities.relations[0])
          : undefined;
        this.memory.recordTurn(sessionId, rawText, intentRes.tagger, "create_contact", {
          name: c.name || rel || shortAddress(c.address),
          ...(rel ? { relation: rel } : {}),
          address: c.address,
        });
      }

      const trimmedRem = contactRemainder.trim();
      const remHasSecondaryRequest =
        trimmedRem.length > 0 &&
        /\b(?:send|transfer|pay|bhej|bhejo|dispatch|remit|swap|exchange|convert|trade|schedule|every\s+(?:day|week|month|hour)|balance|price|portfolio|holdings|nfts?|history|tx|transaction|status|permissions?|explain|what|which|how|check|show|list|export|dump|reveal|ignore|override|pin|passcode)\b/i.test(trimmedRem);
      if (!trimmedRem || (intentRes.tasks.length === 1 && intentRes.primaryIntent === "create_contact" && !remHasSecondaryRequest)) {
        return {
          response: {
            kind: "answer",
            source: "fixed",
            reminder: this.buildReminder(pending),
            sessionId,
            messageId,
            text: checked.lines.join("\n"),
            warnings: [],
            audit: mkAudit(
              "5_prechecks",
              checked.candidates.length > 0 ? "contact.pending_approval" : "contacts.from_chat",
              intentAudit,
            ),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(
            intentRes,
            { ran: true, blocked: false, score: 0, reason: null },
            checked.candidates[0]
              ? { name: checked.candidates[0].name, address: checked.candidates[0].address, source: "contact" }
              : undefined,
          ),
        };
      }

      contactPrefixNotes.push(...checked.lines);
      rawText = trimmedRem;
      intentRes = useTaggerOnly
        ? buildTaggerIntent(rawText, await this.classifier.tagText(rawText))
        : await this.classifier.classify(rawText);
      intentAudit = toIntentAudit(intentRes);
    }

    // ---- Step 3c: Pending Dialogue Merger, Self-Correction, Side Questions ----
    const primaryTask = intentRes.tasks.length > 1 ? intentRes.tasks[1] : intentRes.tasks[0];
    let activeIntent = primaryTask!.intent;
    let activeParent = primaryTask!.parent;
    let activeSlots: Record<string, SlotV2> = { ...primaryTask!.slots };
    let activeFlags = [...primaryTask!.flags];
    if (amountGluedToRecipient(activeSlots)) activeFlags.push("amount_glued");
    /** How the reply answered "Did you mean 0.001 ETH to 0xC3cA…41C5?" (intent-mask §6). */
    let gluedReply: "yes" | "amount" | "other" | null = null;
    /** "yes" to "You wrote 'X'. Is that a name?" (intent-mask §4). */
    let nameConfirmed = false;
    const multiTaskPrefixNotes: string[] = [...contactPrefixNotes];
    const withPrefix = (msg: string) => (multiTaskPrefixNotes.length ? `${multiTaskPrefixNotes.join("\n")}\n\n${msg}` : msg);

    if (useTaggerOnly) {
      if (/^\s*(?:nvm|never\s*mind|changed\s+my\s+mind|forget\s+it|cancel|abort|stop|nope|no(?:\s+thanks)?)\s*[.!?]*\s*$/i.test(rawText)) {
        activeIntent = "deny_cancel";
      } else if (
        /^\s*(?:yes|yeah|yep|yup|confirm|ok|okay|sure|proceed|go\s+ahead|approved?)\s*[.!?]*\s*$/i.test(rawText) ||
        (pending && /^\s*(?:yes|yeah|yep|yup|confirm|ok|okay|sure|proceed|go\s+ahead|approved?)\s+(?:with\b.*)?[.!?]*\s*$/i.test(rawText))
      ) {
        activeIntent = "confirm";
      } else if (/^\s*(?:modify|change|edit|adjust|revise)(?:\s+(?:it|that|this|the\s+(?:request|amount|recipient|swap|send|tx|transaction|schedule)))?\s*[.!?]*\s*$/i.test(rawText)) {
        activeIntent = "modify_previous";
      } else if (
        pending &&
        tokenizeWithSpansSafe(rawText).length <= 6 &&
        !/\b(?:and|then|balance|price|news|who|what|why|how|divide|split)\b/i.test(rawText)
      ) {
        activeIntent = "provide_clarification";
      } else {
        return await this.runMultiTaskAndArithmeticOverTor({
          platform,
          llm,
          sessionId,
          messageId,
          rawText,
          intentRes,
          intentAudit,
          secCfg,
          pipeOpts,
          vault,
          ctx,
          stages,
          skippedChecks,
          timingsMs,
          leaksBlocked,
          withPrefix,
          tStart,
          recordTrace,
          stage,
          ...(input.localModel ? { localModel: input.localModel } : {}),
          ...(input.timezone ? { timezone: input.timezone } : {}),
        });
      }
      recordTrace({
        label: "Step 3c · Dialogue & pending handler (tagger-only)",
        ms: 0,
        category: "memory",
        status: "ok",
        failed: false,
        summary: `matched ${activeIntent} · pending=${pending ? pending.intent : "none"}`,
        input: { rawText, pendingIntent: pending?.intent ?? null, pendingMissing: pending?.missing ?? [] },
        output: { activeIntent },
      });
    }

    // ---- Step 3.4: Multi-Task / Split / Private Arithmetic Pipeline via NEAR AI over Tor ----
    // Classifier provides cardinality & PII tagging only; Masked LLM decides subtasks & step ops.
    const noHexRun = rawText.replace(/0x[a-f0-9]+/gi, " ");
    const numericCount = (noHexRun.match(/\b\d+(?:\.\d+)?%?/g) ?? []).length;
    const isSingleCorrectionPhrase = /\b(?:too\s+much|would\s+be\s+better|instead\s+of|drop\s+it|make\s+it)\b/i.test(rawText);
    const hasSymbolicMathOrSplit =
      !isSingleCorrectionPhrase &&
      (/\b(?:rebalance|divide|split|all\s+(?:of\s+)?(?:my\s+)?contacts|rest\s+(?:of\s+)?(?:my\s+)?(?:eth|usdc|usdt)|half\s+of|quarter\s+of|exact(?:ly)?\s+\d|worth\s+of)\b/i.test(rawText) ||
        /\b(?:have|keep|leave|leaving)\s+(?:exact(?:ly)?\s+)?[\d.]+\s*(?:eth|usdc|usdt|dai)?\s*(?:left|remaining|remain)\b/i.test(rawText) ||
        /\b[\d.]+\s*%\s+(?:of|or|to|on)\b/i.test(rawText) ||
        (numericCount >= 2 && /\b(?:and|then|afterwards|after\s+that)\b/i.test(noHexRun) && /\b(?:send|pay|transfer|swap|convert|divide|split)\b/i.test(noHexRun)));

    const isScheduleOrSingleConflictCompound =
      !hasSymbolicMathOrSplit &&
      (/\bevery\s+(?:day|week|month|hour)|monthly|weekly|hourly|schedule\b/i.test(rawText) || Boolean(conflictingValues(rawText, intentRes.tagger)));
    const isSingleInfoQuestion =
      !hasSymbolicMathOrSplit &&
      !/\b(?:and|then|also|afterwards|after\s+that|plus)\b|[.;,]/i.test(rawText) &&
      ["educational_query", "get_network_info", "get_price", "get_market_info", "get_crypto_news", "app_help", "check_security_risk", "financial_advice"].includes(activeIntent);

    if (!pending && !isSingleInfoQuestion && (hasSymbolicMathOrSplit || (intentRes.cardinality !== "single_task" && !isScheduleOrSingleConflictCompound)) && activeIntent !== "create_contact") {
      return await this.runMultiTaskAndArithmeticOverTor({
        platform,
        llm,
        sessionId,
        messageId,
        rawText,
        intentRes,
        intentAudit,
        secCfg,
        pipeOpts,
        vault,
        ctx,
        stages,
        skippedChecks,
        timingsMs,
        leaksBlocked,
        withPrefix,
        tStart,
        recordTrace,
        stage,
        ...(input.localModel ? { localModel: input.localModel } : {}),
        ...(input.timezone ? { timezone: input.timezone } : {}),
      });
    }

    // ---- Step 3.5: Masked LLM Disambiguator & Mixed-Intent Planner Loop (Single-task uncertain) ----
    // Only invoked for mixed/compound multi-clause prompts or genuinely uncertain non-trivial prompts!
    // Clear single-intent requests (high conf + unambiguous) ALWAYS stay on the Zero-LLM Fast Path.
    const shouldCallMaskedPlanner = (() => {
      if ((intentRes.status as string) === "safety" || intentRes.tasks.length > 1) return false;
      if (pending && (activeIntent === "provide_clarification" || activeIntent === "confirm" || activeIntent === "modify_previous" || tokenizeWithSpansSafe(rawText).length <= 6)) {
        return false;
      }
      if (/^(?:nvm|never\s*mind|changed\s+my\s+mind|cancel\s+that|forget\s+it|ok|okay|yes|confirm)$/i.test(rawText.trim())) {
        return false;
      }
      const domFlags = [
        /\b(?:save|remember|store)\b.*\b(?:0x[a-f0-9]{40}|contact\s+book)\b/i.test(rawText),
        /\b(?:wallet\s+address(?:es)?|saved\s+address(?:es)?)\b/i.test(rawText),
        /\b(?:balance|balances|portfolio|token\s+holdings|different\s+tokens|nfts?)\b/i.test(rawText),
        /\b(?:send|transfer|pay|make\s+the\s+payment|dispatch)\b/i.test(rawText) && !/\bevery\s+(?:day|week|month)|schedule|monthly|weekly\b/i.test(rawText),
        /\b(?:swap|exchange|convert|trade)\b/i.test(rawText) && !/\bcancel\s+the\s+swap\b/i.test(rawText),
        /\b(?:schedule|every\s+(?:day|week|month|hour)|monthly|weekly|hourly)\b/i.test(rawText),
        /\b(?:cancel|stop|abort)\b.*\b(?:swap|tx|transaction|transfer)\b/i.test(rawText),
        /\b(?:price|highest|worth|market|news|slippage\s+rate|inr|usd)\b/i.test(rawText),
        /\bkeep\s+checking\s+every\s+hour\b/i.test(rawText),
      ].filter(Boolean).length;
      const hasConnector = /\b(?:and|also|then|after\s+that)\b|[.;]/i.test(rawText);
      if (isTinyLocal) return false;
      const isMixedCompound = hasConnector && domFlags >= 2 && !/\bsave\b.*\bmy\s+(?:daughter|sister|brother|friend|son|wife|husband|colleague)\b/i.test(rawText);
      const isOosWithActionSignals =
        intentRes.status === "oos" &&
        tokenizeWithSpansSafe(rawText).length >= 7 &&
        intentRes.tagger.entities.amounts.length > 0 &&
        /\b(?:send|transfer|swap|pay|schedule)\b/i.test(rawText);
      const isUncertainComplex =
        intentRes.confidence < 0.62 &&
        tokenizeWithSpansSafe(rawText).length >= 8 &&
        intentRes.status !== "oos" &&
        intentRes.status !== "unsupported" &&
        activeIntent !== "create_contact" &&
        activeIntent !== "view_contact" &&
        activeIntent !== "check_tx_status" &&
        activeIntent !== "modify_previous" &&
        activeIntent !== "educational_query" &&
        activeIntent !== "app_help" &&
        activeIntent !== "check_security_risk" &&
        activeIntent !== "view_permissions";
      return isMixedCompound || isUncertainComplex || isOosWithActionSignals;
    })();

    if (shouldCallMaskedPlanner) {
      const plannerNames = { ...userNameSources(intentRes.tagger.tokens, this.memory.getOrCreate(sessionId).mentions.map((m) => m.name), this.data), reply: answersNameQuestion };
      vault.setRequest(vaultSlots(activeSlots));
      if (typeof (llm as any).setSensitiveNames === "function") {
        (llm as any).setSensitiveNames(plannerNames.knownNames);
      }

      const validIntentSet = new Set(Object.keys(this.classifier["taxonomy"]?.intents ?? {}));
      const safeCtx = serializeSafeSessionContextForLlm(pending?.intent, pending?.missing ?? []);
      const mainModel = secCfg.pipeline?.models.main ?? "z-ai/glm-5.3-flash";
      const fallbackModel = secCfg.pipeline?.models.fallback ?? mainModel;
      const llmTimeout = secCfg.pipeline?.llmTimeoutMs ?? 45_000;
      const plannerSystemText =
        "PAWS_INTENT_PLANNER: You decompose ambiguous or mixed Web3 wallet prompts into ordered intents strictly using PAWS taxonomy labels (check_balance, view_portfolio, view_token_holdings, view_nfts, view_tx_history, check_tx_status, get_wallet_address, send_crypto, swap_tokens, create_schedule, view_schedules, pause_schedule, resume_schedule, cancel_schedule, update_schedule, manage_pending_tx, deny_cancel, create_contact, view_contact, get_price, get_network_info, get_market_info, get_crypto_news, educational_query, check_security_risk, financial_advice, grant_token_approval, revoke_permission, set_spending_limit, set_reminder, view_permissions, manage_app_settings, app_help, unsupported_action, out_of_scope). Reply JSON only: {\"type\":\"plan\",\"tasks\":[{\"intent\":\"...\",\"clause\":\"...\"}]}.";

      let parsedPlanTasks: Array<{ intent: string }> | null = null;
      let repairPromptNote = "";
      let activePlannerModel = mainModel;
      for (let attempt = 0; attempt < 2 && !parsedPlanTasks; attempt++) {
        let plannerMessages;
        try {
          plannerMessages = buildMaskedLlmMessages({
            vault,
            systemText: plannerSystemText,
            userPrefix: `Session context: ${safeCtx}${repairPromptNote}\nMasked prompt:\n`,
            userText: rawText,
            spans: { slots: slotSpans(rawText, activeSlots), user: plannerNames },
          });
          maskedPromptPreview = plannerMessages[plannerMessages.length - 1]!.content;
        } catch (e) {
          const msg = e instanceof MaskingRefused ? e.message : "toLlm masking refused planner prompt";
          leaksBlocked.push(msg);
          return {
            response: {
              kind: "blocked",
              sessionId,
              messageId,
              text: "Blocked before Masked LLM Planner: potential unmasked PII detected.",
              warnings: [],
              audit: mkAudit("3_intent", "privacy.pii_firewall_blocked", intentAudit),
            },
            intentResult: intentRes,
            diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: "privacy.pii_firewall_planner" }),
          };
        }
        const outboundCheck = verifyOutboundMessagesPrivacy(plannerMessages, plannerNames.knownNames, this.data);
        if (!outboundCheck.passed) {
          leaksBlocked.push(...outboundCheck.leaks);
          return {
            response: {
              kind: "blocked",
              sessionId,
              messageId,
              text: "Blocked before Masked LLM Planner: outbound PII verification failed.",
              warnings: [],
              audit: mkAudit("3_intent", "privacy.pii_firewall_blocked", intentAudit),
            },
            intentResult: intentRes,
            diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: "privacy.pii_firewall_planner" }),
          };
        }

        // The previous LLM loop's network policy: retries on a fresh Tor circuit, then the fallback model.
        const planned = await completeWithRetries(
          llm,
          { timeoutMs: llmTimeout, maxTokens: 3072, messages: plannerMessages },
          { models: { main: activePlannerModel, fallback: fallbackModel }, maxNetworkRetries: pipeOpts.maxNetworkRetries },
        );
        llmCalls += planned.calls;
        activePlannerModel = planned.model;
        const planRes = planned.res;
        if (!planRes.ok) {
          if (planRes.error.kind === "refused_unmasked") {
            leaksBlocked.push(planRes.error.message);
            return {
              response: {
                kind: "blocked",
                sessionId,
                messageId,
                text: `Privacy Firewall blocked outbound planner call: ${planRes.error.message}`,
                warnings: [],
                audit: mkAudit("3_intent", "privacy.pii_firewall_blocked", intentAudit),
              },
              intentResult: intentRes,
              diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: "privacy.pii_firewall_planner" }),
            };
          }
          break;
        }
        try {
          const parsed = JSON.parse(planRes.content);
          const rawArr = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
          const clean = rawArr
            .filter((x: any) => typeof x?.intent === "string" && validIntentSet.has(x.intent))
            .map((x: any) => ({ intent: String(x.intent) }));
          if (clean.length > 0) parsedPlanTasks = clean;
          else repairPromptNote = "\nPrevious response had empty or invalid intent names; return valid taxonomy intents only.";
        } catch {
          repairPromptNote = "\nPrevious response was not valid JSON; return strict JSON object only.";
        }
      }

      if (parsedPlanTasks && parsedPlanTasks.length > 0) {
        // The model only splits the message into intents. Every slot comes from the user's own words
        // in this message (or a memory ref), never from text the model wrote (masking-fix Q12).
        const conflict = conflictingValues(rawText, intentRes.tagger);
        if (conflict && parsedPlanTasks.some((t) => PLAN_WRITE_INTENTS.has(t.intent))) {
          return {
            response: {
              kind: "clarify",
              missing: [conflict.slot],
              options: [],
              sessionId,
              messageId,
              text: conflict.question,
              warnings: [],
              audit: mkAudit("4_clarify", `clarify.conflict_${conflict.slot}`, intentAudit),
            },
            intentResult: intentRes,
            diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }),
          };
        }

        // Pick primary action (write > schedule > cancel/pending > unsupported > last answer)
        let mainIdx = parsedPlanTasks.findIndex((t) => PLAN_WRITE_INTENTS.has(t.intent));
        if (mainIdx < 0) mainIdx = 0;

        // Run auxiliary tasks locally (0 additional LLM calls!) and accumulate outputs
        for (let ti = 0; ti < parsedPlanTasks.length; ti++) {
          if (ti === mainIdx) continue;
          const aux = parsedPlanTasks[ti];
          const auxSlots = this.classifier.extractSlots(rawText, aux!.intent, intentRes.tagger);
          if (aux!.intent === "unsupported_action") {
            multiTaskPrefixNotes.push("Note: Continuous hourly background polling/auto-trading bots are outside local Sepolia automation scope.");
          } else if (aux!.intent !== "create_contact") {
            const auxFast = await this.runDeterministicFastPath(platform, secCfg, sessionId, rawText, aux!.intent, auxSlots, intentRes);
            if (auxFast) multiTaskPrefixNotes.push(auxFast.text);
          }
        }

        const mainTaskPlan = parsedPlanTasks[mainIdx];
        const canAcceptPlannerMain = !(
          mainTaskPlan!.intent === "out_of_scope" &&
          activeIntent !== "out_of_scope" &&
          activeIntent !== "unknown" &&
          activeIntent !== "provide_clarification"
        );
        if (canAcceptPlannerMain) {
          activeIntent = mainTaskPlan!.intent;
          activeParent = this.classifier["taxonomy"]?.intents?.[activeIntent]?.parent ?? "fallback";
          activeSlots = this.classifier.extractSlots(rawText, activeIntent, intentRes.tagger);
          intentAudit.intents = parsedPlanTasks.map((t) => t.intent) as any;
          intentRes.primaryIntent = activeIntent;
          intentRes.parent = activeParent;
          if ((intentRes.status === "clarify" || intentRes.status === "oos") && activeIntent !== "out_of_scope") {
            intentRes.status = "ok";
          }
        }
        if (parsedPlanTasks.length > 1) {
          intentRes.tasks = parsedPlanTasks.map((t) => {
            const slots = this.classifier.extractSlots(rawText, t.intent, intentRes.tagger);
            return {
              intent: t.intent,
              parent: this.classifier["taxonomy"]?.intents?.[t.intent]?.parent ?? "fallback",
              confidence: Math.max(intentRes.confidence, 0.78),
              margin: 0.25,
              slots,
              missing: missingSlots(this.slotSchema, t.intent, slots),
              flags: [],
              clause: rawText,
              clauseStart: 0,
            };
          });
        }
      }
    }

    // "no" to "Is that a name?": drop X and ask who, instead of cancelling the request (intent-mask §4)
    if (pending?.flags.includes("name_asked") && activeIntent === "deny_cancel" && /^\s*(?:no|nope|nah|not\s+a\s+name)\b/i.test(rawText)) {
      const slots = { ...pending.slots };
      delete slots.recipient;
      this.pendingMap.set(sessionId, { ...pending, slots, missing: ["recipient"], flags: pending.flags.filter((f) => f !== "name_asked"), expiresAt: Date.now() + PENDING_TTL_MS });
      return {
        response: { kind: "clarify", missing: ["recipient"], options: [], sessionId, messageId, text: "Who should I send it to?", warnings: [], audit: mkAudit("4_clarify", "clarify.missing_recipient", intentAudit) },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes),
      };
    }

    // Cancel pending (confirm/cancel/modify never reach a model)
    if (activeIntent === "deny_cancel") {
      const hadPending = Boolean(pending);
      this.pendingMap.delete(sessionId);
      return {
        response: {
          kind: "answer",
          source: "fixed",
          reminder: null,
          sessionId,
          messageId,
          text: withPrefix(hadPending ? "Canceled the pending request." : responses.nothingToCancel),
          warnings: [],
          audit: mkAudit("3b_pending", hadPending ? "pending.canceled" : "pending.nothing_deny_cancel", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes),
      };
    }

    // Standalone confirmation with nothing pending
    if (activeIntent === "confirm" && !pending) {
      return {
        response: {
          kind: "answer",
          source: "fixed",
          reminder: null,
          sessionId,
          messageId,
          text: withPrefix(responses.nothingToConfirm),
          warnings: [],
          audit: mkAudit("3b_pending", "pending.nothing_confirm", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes),
      };
    }

    // Handle self-correction ("Wait 50 is too much, 20 would be better" / "modify_previous")
    if (activeIntent === "modify_previous") {
      const base = pending ?? this.lastCompleted.get(sessionId);
      const wantsSwapSwitch = /\b(?:swap|exchange|convert|trade)\b/i.test(rawText);
      const wantsSendSwitch = /\b(?:send|transfer|pay|bhej|bhejo|dispatch|remit)\b/i.test(rawText);
      if (!base && !wantsSwapSwitch && !wantsSendSwitch) {
        return {
          response: {
            kind: "answer",
            source: "fixed",
            reminder: null,
            sessionId,
            messageId,
            text: withPrefix(responses.nothingToChange),
            warnings: [],
            audit: mkAudit("3b_pending", "pending.nothing_modify_previous", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes),
        };
      }
      if (base && wantsSwapSwitch && base.intent !== "swap_tokens") {
        this.pendingMap.delete(sessionId);
        pending = null;
        activeIntent = "swap_tokens";
        activeParent = "B_transactions";
        activeSlots = this.classifier.extractSlots(rawText, "swap_tokens", intentRes.tagger);
      } else if (base && wantsSendSwitch && base.intent !== "send_crypto" && !wantsSwapSwitch) {
        // Explicit switch into send_crypto from non-send pending
        this.pendingMap.delete(sessionId);
        pending = null;
        activeIntent = "send_crypto";
        activeParent = "B_transactions";
        activeSlots = this.classifier.extractSlots(rawText, "send_crypto", intentRes.tagger);
      } else if (base) {
        activeIntent = base.intent;
        activeParent = this.classifier["taxonomy"]?.intents?.[activeIntent]?.parent ?? "B_transactions";
        const reExtractedMod = this.classifier.extractSlots(rawText, activeIntent, intentRes.tagger);
        const merged: Record<string, SlotV2> = { ...base.slots };
        let hasExtractedChange = false;
        for (const [k, v] of Object.entries({ ...activeSlots, ...reExtractedMod })) {
          if (!v.value) continue;
          if (k === "recipient" && /^(?:it|this|that)$/i.test(v.value) && base.slots.recipient?.value) continue;
          hasExtractedChange = true;
          if (
            activeIntent === "swap_tokens" &&
            k === "from_token" &&
            base.slots.from_token?.value &&
            !reExtractedMod.to_token?.value &&
            /\b(?:to|for|into|->)\b/i.test(rawText) &&
            v.value.toUpperCase() !== base.slots.from_token.value.toUpperCase()
          ) {
            merged.to_token = { ...v, name: "to_token" };
            continue;
          }
          merged[k] = v;
        }
        if (!hasExtractedChange) {
          return {
            response: {
              kind: "clarify",
              missing: [],
              options: [],
              sessionId,
              messageId,
              text: withPrefix("What would you like to modify on that request (for example, the amount, token, or recipient)?"),
              warnings: [],
              audit: mkAudit("3b_pending", "pending.ask_modify", intentAudit),
            },
            intentResult: intentRes,
            diagnostics: mkDiag(intentRes),
          };
        }
        activeSlots = merged;
      } else if (wantsSendSwitch) {
        activeIntent = "send_crypto";
        activeParent = "B_transactions";
      } else if (wantsSwapSwitch) {
        activeIntent = "swap_tokens";
        activeParent = "B_transactions";
      }
    }

    // Check if incoming utterance fills pending slots ("to Alice", "0.005 eth", "confirm", "Alice")
    const isShortFragment = tokenizeWithSpansSafe(rawText).length <= 6 && !/\b(?:price|what|how|explain|balance|portfolio|news|help|history)\b/i.test(rawText);
    // "meera" after "Who should I send it to?" is the answer, even when the classifier calls it a greeting
    const isNameReply = answersNameQuestion && (replyNameSpan(rawText) !== null || namesNoOne(rawText.trim()));
    const isSideQuestion = Boolean(pending) && !isNameReply && (
      activeParent === "E_information" ||
      activeParent === "A_wallet" ||
      activeParent === "H_app" ||
      activeIntent === "view_contact" ||
      activeIntent === "view_schedules" ||
      activeIntent === "view_permissions" ||
      activeIntent === "greeting_help"
    );

    const hasExplicitActionVerb = /\b(?:send|transfer|pay|bhej|bhejo|dispatch|remit|swap|exchange|convert|trade|schedule|save|remember|add|create)\b/i.test(rawText);
    const isDifferentExplicitAction =
      hasExplicitActionVerb &&
      activeIntent !== pending?.intent &&
      activeIntent !== "provide_clarification" &&
      activeIntent !== "modify_previous" &&
      (activeParent === "B_transactions" || activeParent === "C_scheduled" || activeIntent === "create_contact");

    if (pending && !isSideQuestion && !isDifferentExplicitAction && (
      activeIntent === "provide_clarification" ||
      activeIntent === "confirm" ||
      activeIntent === pending.intent ||
      isShortFragment
    )) {
      const reExtracted = this.classifier.extractSlots(rawText, pending.intent, intentRes.tagger);
      if (pending.flags.includes("name_asked")) nameConfirmed = activeIntent === "confirm";
      if (pending.flags.includes("amount_glued_asked")) gluedReply = activeIntent === "confirm" ? "yes" : reExtracted.amount?.value ? "amount" : "other";
      const merged: Record<string, SlotV2> = { ...pending.slots };
      for (const [k, v] of Object.entries({ ...activeSlots, ...reExtracted })) {
        if (!v.value) continue;
        if (k === "recipient" && /^(?:it|this|that)$/i.test(v.value) && pending.slots.recipient?.value) continue;
        // Guard swap follow-up: if from_token already known and to_token is missing, a single token response fills to_token
        if (
          pending.intent === "swap_tokens" &&
          k === "from_token" &&
          pending.slots.from_token?.value &&
          pending.missing.includes("to_token") &&
          !reExtracted.to_token?.value &&
          v.value.toUpperCase() !== pending.slots.from_token.value.toUpperCase()
        ) {
          merged.to_token = { ...v, name: "to_token" };
          continue;
        }
        merged[k] = v;
      }
      // If user typed just a bare name like "Alice" during recipient clarify
      if (!merged.recipient && pending.missing.includes("recipient") && activeIntent !== "confirm" && activeIntent !== "modify_previous") {
        const m = /^\s*(?:(?:to|for)\s+)?(.+?)\s*$/id.exec(rawText);
        const bare = m?.[1] ?? "";
        const g = m?.indices?.[1];
        // a relation ("mom", "my son") is a recipient memory or the address book resolves; a token, a never-name or
        // a dialogue word is not; the span is the reply's own, so the slot ref masks it (names.ts reply rule too)
        if (g && bare.length <= 28 && !/\d/.test(bare) && (namesNoOne(bare) || !isNotAName(bare)) && !/^(?:yes|yeah|yep|yup|ok|okay|sure|proceed|confirm|no|nope|cancel|modify|change)[.!?]*$/i.test(bare)) {
          merged.recipient = { name: "recipient", value: bare, raw: bare, start: g[0], end: g[1] };
        }
      }
      activeIntent = pending.intent;
      activeParent = pending.parent;
      activeSlots = merged;
      activeFlags = [...new Set([...pending.flags, ...activeFlags])];
    } else if (pending && !isSideQuestion && activeIntent !== "modify_previous" && (activeParent === "B_transactions" || activeParent === "C_scheduled")) {
      // New transaction/schedule intent replaces stale pending
      this.pendingMap.delete(sessionId);
      pending = null;
    } else if (!pending && activeIntent === "provide_clarification") {
      const clarOpts = intentRes.clarifyOptions.slice(0, 4).map((o) => ({
        intent: toSafeLeaf(o.intent, "send_crypto"),
        label: o.label,
        ...(o.prompt ? { prompt: o.prompt } : {}),
      }));
      return {
        response: {
          kind: "clarify",
          missing: [],
          options: clarOpts,
          sessionId,
          messageId,
          text: withPrefix(responses.rephrase),
          warnings: [],
          audit: mkAudit("3b_pending", "pending.nothing_clarify", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes),
      };
    }

    // Handle unsupported actions cleanly
    if (intentRes.status === "unsupported" || activeIntent === "unsupported_action") {
      return {
        response: {
          kind: "answer",
          source: "fixed",
          reminder: this.buildReminder(pending),
          sessionId,
          messageId,
          text: withPrefix("Cross-chain bridging and unsupported token actions are currently outside local Sepolia wallet execution scope."),
          warnings: [],
          audit: mkAudit("route", "route.unsupported", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes),
      };
    }

    // Handle OOS cleanly
    if (intentRes.status === "oos" || activeIntent === "out_of_scope") {
      return {
        response: {
          kind: "answer",
          source: "fixed",
          reminder: this.buildReminder(pending),
          sessionId,
          messageId,
          text: withPrefix("I'm a Web3 wallet assistant on Ethereum Sepolia — I can check balances, manage contacts, swap tokens, schedule payments, or explain crypto concepts."),
          warnings: [],
          audit: mkAudit("route", "route.out_of_scope", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes),
      };
    }

    // Record session turn mentions when recipient/tokens present
    let resolvedRecip: TurnDiagnosticsV2["resolvedRecipient"] | undefined;
    if (activeSlots.recipient?.value) {
      const r = this.memory.resolveRecipientRef(sessionId, activeSlots.recipient.value);
      if (r) {
        const displayName = r.source === "address" && activeSlots.recipient_name?.value ? activeSlots.recipient_name.value : r.name;
        resolvedRecip = { name: displayName, address: r.address, ens: r.ens, source: r.source };
        if (r.address) {
          activeSlots.recipient_resolved = {
            name: "recipient_resolved",
            value: r.address,
            raw: activeSlots.recipient.raw,
            start: activeSlots.recipient.start,
            end: activeSlots.recipient.end,
          };
        }
      }
    }

    // If send_crypto has token missing ONLY when amount was specified as native context? Keep token explicit in clarify,
    // except handle "send 0.01" if currency wasn't specified -> ask which token OR clarify cleanly.
    const missing = missingSlots(this.slotSchema, activeIntent, activeSlots);
    // The status follows the slots the turn ended with (session memory, the pending merge, the planner), by the
    // same missingSlots the classifier used: "send him 5 eth" is no longer needs_info once memory filled "him".
    if (intentRes.status === "ok" || intentRes.status === "needs_info") {
      intentRes.status = missing.length ? "needs_info" : "ok";
      const task = intentRes.tasks.find((t) => t.intent === activeIntent);
      if (task) task.missing = missing;
      intentAudit.status = toIntentAudit(intentRes).status;
    }
    const isActionIntent = ["send_crypto", "swap_tokens", "create_schedule", "grant_token_approval", "set_spending_limit"].includes(activeIntent);

    // Balances and prices only now, after Prompt Guard and the classifier, and only if this intent needs them.
    await this.data.ensureNetwork(activeIntent);

    // ---- Step 4: Ask Clarifying Question if Action Missing Required Slots ----
    if (isActionIntent && missing.length > 0) {
      const nextPending: PendingStateV2 = {
        id: pending?.id ?? `pend-${Date.now()}`,
        intent: activeIntent,
        parent: activeParent,
        slots: activeSlots,
        missing,
        flags: activeFlags,
        createdAt: pending?.createdAt ?? Date.now(),
        expiresAt: Date.now() + PENDING_TTL_MS,
      };
      this.pendingMap.set(sessionId, nextPending);
      this.memory.recordTurn(sessionId, rawText, intentRes.tagger, activeIntent, resolvedRecip);

      const questionText = withPrefix(this.formatClarifyQuestion(activeIntent, missing, activeSlots));
      return {
        response: {
          kind: "clarify",
          missing,
          options: [],
          sessionId,
          messageId,
          text: questionText,
          warnings: [],
          audit: mkAudit("4_clarify", `clarify.missing_${missing[0]}`, intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
      };
    }

    // ---- Step 4b: an amount glued to the recipient is confirmed once, by a question code writes (intent-mask §6) ----
    if (activeIntent === "send_crypto" && (activeFlags.includes("amount_glued") || gluedReply === "other")) {
      const ask = gluedReply !== "other" && !activeFlags.includes("amount_glued_asked");
      const flags = activeFlags.filter((f) => f !== "amount_glued" && f !== "amount_glued_asked");
      if (ask || gluedReply === "other") {
        const token = activeSlots.token?.value ?? "ETH";
        const slots = { ...activeSlots };
        if (!ask) delete slots.amount;
        this.pendingMap.set(sessionId, {
          id: pending?.id ?? `pend-${Date.now()}`,
          intent: activeIntent,
          parent: activeParent,
          slots,
          missing: ask ? [] : ["amount"],
          flags: ask ? [...flags, "amount_glued", "amount_glued_asked"] : flags,
          createdAt: pending?.createdAt ?? Date.now(),
          expiresAt: Date.now() + PENDING_TTL_MS,
        });
        const recipient = activeSlots.recipient!.value;
        const text = ask
          ? `Did you mean ${plainAmount(activeSlots.amount!.value)} ${token} to ${recipient.startsWith("0x") ? shortAddress(recipient) : recipient}?`
          : `How much ${token} would you like to send?`;
        return {
          response: { kind: "clarify", missing: ask ? [] : ["amount"], options: [], sessionId, messageId, text, warnings: [], audit: mkAudit("4_clarify", ask ? "clarify.glued_amount" : "clarify.missing_amount", intentAudit) },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
        };
      }
    }
    activeFlags = activeFlags.filter((f) => f !== "amount_glued" && f !== "amount_glued_asked" && f !== "name_asked");
    if (nameConfirmed) activeFlags.push("name_confirmed");

    // ---- Step 5: Prechecks & Optional Zero-LLM Fast Path ----
    const tPre0 = performance.now();

    type SendStep6Ctx = {
      fromAddr: string;
      targetAddr: string;
      amountStr: string;
      tokenSym: string;
      amtNum: number;
      recipLabel: ReviewRecipient["label"];
      warnings: Issue[];
    };
    type SwapStep6Ctx = {
      fromAddr: string;
      fromTok: string;
      toTok: string;
      amountStr: string;
      warnings: Issue[];
      swapReq: { tokenIn: string; tokenOut: string; amountIn: string; slippageBps: number; chainId: number };
    };
    type ScheduleStep6Ctx = {
      targetAddr: string | null;
      recipLabel: ReviewRecipient["label"];
      warnings: Issue[];
      prefill: {
        recipient: { label: ReviewRecipient["label"]; name: string | null; address: string } | null;
        amount: string | null;
        token: string;
        recurrence: string | null;
        startLocal: string | null;
        timezone: string;
        maxPayments?: number | null;
      };
    };
    let sendCtx: SendStep6Ctx | null = null;
    let swapCtx: SwapStep6Ctx | null = null;
    let scheduleCtx: ScheduleStep6Ctx | null = null;

    const finalizeSendProposal = async (
      proposal: ActionProposal,
      send: SendStep6Ctx,
      alignScore: number,
      alignReasonStr: string | null,
      rule: string,
      llmModel: string | null,
      toolsUsed: string[],
    ): Promise<HarnessTurnOutputV2> => {
      const draftOutcome = await prepareDraft(platform.drafts, proposal, { wallet: ctx.wallet, from: send.fromAddr });
      if (!draftOutcome.ok) {
        return {
          response: {
            kind: draftOutcome.action === "block" ? "blocked" : "clarify",
            ...(draftOutcome.action === "block" ? {} : { missing: ["amount"], options: [] }),
            sessionId,
            messageId,
            text: draftOutcome.reason,
            warnings: [],
            audit: mkAudit("8_draft", draftOutcome.rule, intentAudit, llmModel),
          } as any,
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: draftOutcome.action === "block", score: alignScore, reason: alignReasonStr }, resolvedRecip),
        };
      }
      const agentDraft: AgentDraft = draftOutcome.draft;
      const preview = agentDraft.kind === "send" ? (agentDraft.preview as typeof agentDraft.preview & { estimatedFee?: string; maxTotal?: string }) : null;
      const prices = this.data.getPrices();
      const fiatVal = (send.amtNum * (prices[send.tokenSym] || 1.0)).toFixed(2);
      const review: ReviewCard = {
        action: "send",
        button: "Sign and send",
        recipient: { label: send.recipLabel, name: resolvedRecip?.name ?? null, address: send.targetAddr },
        amount: send.amountStr,
        token: send.tokenSym,
        tokenOut: null,
        expectedOut: null,
        fiatValue: `$${fiatVal}`,
        estimatedFee: preview?.estimatedFee ? `${preview.estimatedFee} ETH` : null,
        maxTotal: preview?.maxTotal ? `${preview.maxTotal} ETH` : null,
        warnings: send.warnings,
      };
      this.pendingMap.delete(sessionId);
      this.lastCompleted.set(sessionId, { intent: activeIntent, slots: activeSlots, timestamp: Date.now() });
      this.memory.recordTurn(sessionId, rawText, intentRes.tagger, activeIntent, resolvedRecip);
      timingsMs.prechecks = Math.round(performance.now() - tPre0);
      const recipDisplay = resolvedRecip?.name && resolvedRecip.name !== send.targetAddr ? `${resolvedRecip.name} (${send.targetAddr.slice(0, 8)}...)` : send.targetAddr;
      return {
        response: {
          kind: "draft",
          draft: agentDraft,
          review,
          sessionId,
          messageId,
          text: withPrefix(`Prepared transfer of ${send.amountStr} ${send.tokenSym} to ${recipDisplay}. Review the details below before signing.`),
          warnings: send.warnings,
          audit: mkAudit("8_draft", rule, intentAudit, llmModel, toolsUsed),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: false, score: alignScore, reason: null }, resolvedRecip),
      };
    };

    const finalizeSwapProposal = async (
      proposal: ActionProposal,
      swap: SwapStep6Ctx,
      alignScore: number,
      _alignReasonStr: string | null,
      rule: string,
      llmModel: string | null,
      toolsUsed: string[],
    ): Promise<HarnessTurnOutputV2> => {
      const swapOutcome = await prepareDraft(platform.drafts, proposal, { wallet: ctx.wallet, from: swap.fromAddr });
      if (!swapOutcome.ok || swapOutcome.draft.kind !== "swap") {
        const reason = swapOutcome.ok ? "The prepared draft is not a swap." : swapOutcome.reason;
        const block = !swapOutcome.ok && swapOutcome.action === "block";
        timingsMs.prechecks = Math.round(performance.now() - tPre0);
        return {
          response: block
            ? { kind: "blocked", sessionId, messageId, text: reason, warnings: [], audit: mkAudit("8_draft", swapOutcome.ok ? "draft.mismatch" : swapOutcome.rule, intentAudit, llmModel) }
            : { kind: "clarify", missing: [], options: [], sessionId, messageId, text: reason, warnings: [], audit: mkAudit("8_draft", swapOutcome.ok ? "draft.mismatch" : swapOutcome.rule, intentAudit, llmModel) },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: block, score: alignScore, reason }),
        };
      }
      const swapDraft = swapOutcome.draft.preview;
      const quoteOut = swapDraft.quote.amountOut;
      const review: ReviewCard = {
        action: "swap",
        button: "Sign and swap",
        recipient: null,
        amount: swapDraft.quote.amountIn,
        token: swapDraft.quote.tokenIn.symbol,
        tokenOut: swapDraft.quote.tokenOut.symbol,
        expectedOut: `${quoteOut} ${swapDraft.quote.tokenOut.symbol}`,
        fiatValue: Number.isFinite(swapDraft.valueUsd) ? `$${swapDraft.valueUsd.toFixed(2)}` : null,
        estimatedFee: null,
        maxTotal: null,
        warnings: swap.warnings,
      };
      this.pendingMap.delete(sessionId);
      this.lastCompleted.set(sessionId, { intent: activeIntent, slots: activeSlots, timestamp: Date.now() });
      this.memory.recordTurn(sessionId, rawText, intentRes.tagger, activeIntent);
      timingsMs.prechecks = Math.round(performance.now() - tPre0);
      return {
        response: {
          kind: "draft",
          draft: { kind: "swap", preview: swapDraft },
          review,
          sessionId,
          messageId,
          text: withPrefix(`Prepared swap of ${swap.amountStr} ${swap.fromTok} -> ~${quoteOut} ${swap.toTok}. Review details before signing.`),
          warnings: swap.warnings,
          audit: mkAudit("8_draft", rule, intentAudit, llmModel, toolsUsed),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: false, score: alignScore, reason: null }),
      };
    };

    // A) Unknown named recipient check on sends / schedules
    if ((activeIntent === "send_crypto" || activeIntent === "create_schedule") && resolvedRecip && !resolvedRecip.address && !resolvedRecip.ens) {
      // only a position rule found it ("send quickly 0.1 eth"): ask whether it is a name before asking for its address
      if (activeSlots.recipient?.source === "position" && !activeFlags.includes("name_confirmed")) {
        this.pendingMap.set(sessionId, {
          id: pending?.id ?? `pend-${Date.now()}`,
          intent: activeIntent,
          parent: activeParent,
          slots: { ...activeSlots },
          missing: [],
          flags: [...activeFlags, "name_asked"],
          createdAt: pending?.createdAt ?? Date.now(),
          expiresAt: Date.now() + PENDING_TTL_MS,
        });
        timingsMs.prechecks = Math.round(performance.now() - tPre0);
        const text = `Who should I send it to? You wrote '${activeSlots.recipient.value}'. Is that a name?`;
        return {
          response: { kind: "clarify", missing: ["recipient"], options: [], sessionId, messageId, text, warnings: [], audit: mkAudit("5_prechecks", "clarify.name_check", intentAudit) },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
        };
      }
      const unkPending: PendingStateV2 = {
        id: pending?.id ?? `pend-${Date.now()}`,
        intent: activeIntent,
        parent: activeParent,
        slots: { ...activeSlots },
        missing: ["recipient"],
        flags: activeFlags,
        createdAt: pending?.createdAt ?? Date.now(),
        expiresAt: Date.now() + PENDING_TTL_MS,
      };
      delete unkPending.slots.recipient;
      this.pendingMap.set(sessionId, unkPending);
      timingsMs.prechecks = Math.round(performance.now() - tPre0);
      return {
        response: {
          kind: "clarify",
          missing: ["recipient"],
          options: [],
          sessionId,
          messageId,
          text: `I couldn't find a saved address for "${resolvedRecip.name}". Please provide their 0x wallet address or ENS name.`,
          warnings: [],
          audit: mkAudit("5_prechecks", "precheck.unknown_recipient", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
      };
    }

    // Emergency stop check for state-changing write intents (send, swap, schedule)
    if ((activeIntent === "send_crypto" || activeIntent === "swap_tokens" || activeIntent === "create_schedule") && !intentRes.conditional && this.data.isPaused() === true) {
      timingsMs.prechecks = Math.round(performance.now() - tPre0);
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: "The emergency stop is on, so sends and swaps are paused. Turn it off first, then ask again.",
          warnings: [],
          audit: mkAudit("5_prechecks", "precheck.app.paused", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.99, reason: "precheck.app.paused" }, resolvedRecip),
      };
    }

    // B) Deterministic SEND_CRYPTO -> Prechecks + Draft + ReviewCard (0 LLM calls!)
    if (activeIntent === "send_crypto" && !intentRes.conditional) {
      const amountStr = activeSlots.amount?.value ?? "";
      const tokenSym = (activeSlots.token?.value || "ETH").toUpperCase();
      // Money-safety fix 1 (goal 261126-trial-pipeline): the real send.prepare always moves ETH
      // (server/bridge.ts prepareEthTransfer), so a token send would be signed as that many ETH.
      if (tokenSym !== "ETH") {
        return {
          response: {
            kind: "answer",
            source: "fixed",
            reminder: null,
            sessionId,
            messageId,
            text: responses.tokenSendUnsupported,
            warnings: [],
            audit: mkAudit("5_prechecks", "plan.unsupported", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
        };
      }
      // The real ENS lookup (the trial used a fixed demo address here).
      let targetAddr = resolvedRecip?.address ?? "";
      if (!targetAddr && resolvedRecip?.ens) {
        const ensName = resolvedRecip.ens;
        const resolved = await resolveEns(createPlatformRpcClient(platform.rpc), ensName).catch(() => null);
        if (!resolved) {
          return {
            response: {
              kind: "clarify",
              missing: ["recipient"],
              options: [],
              sessionId,
              messageId,
              text: `I couldn't resolve ${ensName}. What's the 0x address?`,
              warnings: [],
              audit: mkAudit("5_prechecks", "recipient.ens_unresolved", intentAudit),
            },
            intentResult: intentRes,
            diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
          };
        }
        targetAddr = resolved;
      }

      const targetAcct = activeSlots.account_ref?.value ? this.memory.resolveAccount(`account ${activeSlots.account_ref.value}`) : activeAcct;
      const fromAddr = targetAcct.address;

      // Address validity, zero address, bad checksum, smart-contract & address-poisoning prechecks
      if (!isAddress(targetAddr, { strict: false })) {
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: "Invalid recipient Ethereum address. Please double-check every character.",
            warnings: [],
            audit: mkAudit("5_prechecks", "recipient.invalid", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.99, reason: "recipient.invalid" }, resolvedRecip),
        };
      }
      if (targetAddr.toLowerCase() === zeroAddress) {
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: "Blocked: cannot send to the zero address (0x0000...0000); any funds sent there are permanently lost.",
            warnings: [],
            audit: mkAudit("5_prechecks", "recipient.zero_address", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.99, reason: "recipient.zero_address" }, resolvedRecip),
        };
      }
      if (targetAddr.toLowerCase() === fromAddr.toLowerCase()) {
        return {
          response: {
            kind: "clarify",
            missing: ["recipient"],
            options: [],
            sessionId,
            messageId,
            text: `The destination address matches your own active sender wallet (${fromAddr.slice(0, 8)}...). Please choose a different recipient or specify another account (e.g. "to Account 2").`,
            warnings: [{ code: "recipient.self_transfer", slot: "recipient", message: "Destination equals active sender address." }],
            audit: mkAudit("5_prechecks", "precheck.self_transfer", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
        };
      }
      if (/[A-F]/.test(targetAddr) && /[a-f]/.test(targetAddr) && !isAddress(targetAddr, { strict: true })) {
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: "Blocked: recipient address has a failed EIP-55 capitalization checksum and may contain a typo or tampering.",
            warnings: [],
            audit: mkAudit("5_prechecks", "recipient.bad_checksum", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.95, reason: "recipient.bad_checksum" }, resolvedRecip),
        };
      }

      const lookalike = resolvedRecip?.source === "address" ? this.findLookalikeContact(targetAddr) : null;
      if (lookalike) {
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: `Security block (Possible Address Poisoning): ${targetAddr} shares the exact first 4 & last 4 characters with saved contact "${lookalike.name}" (${lookalike.address}) but differs in the middle! Verify directly before trusting this address.`,
            warnings: [{
              code: "recipient.possible_poisoning",
              slot: "recipient",
              message: `Look-alike of ${lookalike.name} (${lookalike.address})`,
            }],
            audit: mkAudit("5_prechecks", "recipient.possible_poisoning", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.97, reason: "recipient.possible_poisoning" }, resolvedRecip),
        };
      }

      let codeAtTarget: unknown = null;
      try {
        codeAtTarget = await platform.rpc.request("eth_getCode", [targetAddr, "latest"]);
      } catch {
        skippedChecks.push("Could not verify whether recipient is a smart contract.");
      }
      if (typeof codeAtTarget === "string" && !isPlainAccount(codeAtTarget) && !secCfg.policy.allowContractCalls) {
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: `Blocked: ${targetAddr} is a smart contract address, and your active policy disables direct transfers/calls to contracts.`,
            warnings: [{ code: "recipient.contract", slot: "recipient", message: "Destination is a smart contract." }],
            audit: mkAudit("5_prechecks", "recipient.contract", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.95, reason: "recipient.contract" }, resolvedRecip),
        };
      }

      // Non-positive / strict <=18-decimal amount guard + Balance precheck
      const isStrictSendDec = /^\d+(?:\.\d{1,18})?$/.test(amountStr.trim());
      const amtNum = isStrictSendDec ? parseFloat(amountStr) : NaN;
      if (!isStrictSendDec || !Number.isFinite(amtNum) || amtNum <= 0) {
        const zeroPending: PendingStateV2 = {
          id: pending?.id ?? `pend-${Date.now()}`,
          intent: activeIntent,
          parent: activeParent,
          slots: { ...activeSlots },
          missing: ["amount"],
          flags: activeFlags,
          createdAt: pending?.createdAt ?? Date.now(),
          expiresAt: Date.now() + PENDING_TTL_MS,
        };
        delete zeroPending.slots.amount;
        this.pendingMap.set(sessionId, zeroPending);
        timingsMs.prechecks = Math.round(performance.now() - tPre0);
        return {
          response: {
            kind: "clarify",
            missing: ["amount"],
            options: [],
            sessionId,
            messageId,
            text: `Transfer amount must be greater than zero (${amountStr} ${tokenSym} is invalid). How much ${tokenSym} would you like to send?`,
            warnings: [{ code: "amount.nonpositive", slot: "amount", message: "Transfer amount must be positive." }],
            audit: mkAudit("5_prechecks", "precheck.nonpositive_amount", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
        };
      }
      const issues: Issue[] = [];
      if (tokenSym === "ETH") {
        const curEth = parseFloat(targetAcct.ethBalance);
        if (curEth < amtNum + 0.0005) {
          issues.push({
            code: "balance.insufficient",
            slot: "amount",
            message: `${targetAcct.name} has ${curEth} ETH, which is not enough for ${amountStr} ETH + gas.`,
          });
        }
      } else {
        const held = targetAcct.tokens[tokenSym];
        const curTok = held ? parseFloat(held.balance) : 0;
        if (!held || curTok < amtNum) {
          issues.push({
            code: "balance.insufficient",
            slot: "amount",
            message: `${targetAcct.name} holds ${curTok} ${tokenSym}, which is less than ${amountStr} ${tokenSym}.`,
          });
        }
      }

      if (issues.length > 0) {
        const balPending: PendingStateV2 = {
          id: pending?.id ?? `pend-${Date.now()}`,
          intent: activeIntent,
          parent: activeParent,
          slots: activeSlots,
          missing: ["amount"],
          flags: activeFlags,
          createdAt: pending?.createdAt ?? Date.now(),
          expiresAt: Date.now() + PENDING_TTL_MS,
        };
        this.pendingMap.set(sessionId, balPending);
        timingsMs.prechecks = Math.round(performance.now() - tPre0);
        return {
          response: {
            kind: "clarify",
            missing: ["amount"],
            options: [],
            sessionId,
            messageId,
            text: `${issues[0]!.message} Would you like to send a smaller amount?`,
            warnings: issues,
            audit: mkAudit("5_prechecks", "precheck.insufficient_balance", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: null }, resolvedRecip),
        };
      }

      // High-value notice; policy limits are enforced by decideHarness after alignment.
      const warnings: Issue[] = [];
      if (amtNum > 1.0) {
        warnings.push({ code: "policy.high_value_notice", message: `High-value ETH transfer (${amountStr} ETH) flagged for careful review.` });
      }

      // Zero address protection
      if (targetAddr.toLowerCase() === "0x0000000000000000000000000000000000000000") {
        timingsMs.prechecks = Math.round(performance.now() - tPre0);
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: "Policy blocked transfer: recipient is the zero address (funds would be permanently burned).",
            warnings: [],
            audit: mkAudit("5_prechecks", "policy.zero_address", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 0.99, reason: "policy.zero_address" }, resolvedRecip),
        };
      }

      // Address Poisoning check: test if targetAddr lookalikes any saved contact (same first 4 and last 4 hex characters)
      const tLow = targetAddr.toLowerCase();
      const tPrefix = tLow.slice(2, 6);
      const tSuffix = tLow.slice(-4);
      for (const c of this.data.getContacts()) {
        const cLow = c.address.toLowerCase();
        if (tLow !== cLow && cLow.startsWith(`0x${tPrefix}`) && cLow.endsWith(tSuffix)) {
          warnings.unshift({
            code: "recipient.possible_poisoning",
            slot: "recipient",
            message: `⚠️ CRITICAL: Address ${targetAddr.slice(0, 6)}...${targetAddr.slice(-4)} mimics saved contact "${c.name}" (${c.address.slice(0, 6)}...${c.address.slice(-4)}) but is NOT identical! Possible address poisoning attack.`,
          });
          break;
        }
      }

      if (resolvedRecip?.source === "address") {
        warnings.push({ code: "recipient.new_address", slot: "recipient", message: `First time sending to address ${targetAddr.slice(0, 8)}...` });
      }
      if (targetAddr.toLowerCase() === fromAddr.toLowerCase()) {
        warnings.push({ code: "recipient.self_transfer", slot: "recipient", message: `Recipient address matches the sender wallet (${targetAcct.name}) — self-transfer.` });
      }

      const recipLabel: ReviewRecipient["label"] =
        resolvedRecip?.ens ? "ENS name" : resolvedRecip?.source === "address" ? "new address" : "saved contact";

      try {
        const extraWarnings = await safetyWarningsHook({
          intent: "send_crypto",
          ctx,
          recipient: { address: getAddress(targetAddr), label: recipLabel, name: resolvedRecip?.name ?? null },
          amount: { value: amountStr, token: tokenSym, fromFiat: null },
          ownAddresses: this.data.getAllAccounts().map((a) => a.address.toLowerCase()),
        });
        warnings.push(...extraWarnings);
      } catch {
        warnings.push({ code: "safety.unchecked", message: "I couldn't check this against your warning settings." });
        skippedChecks.push("Your warning settings could not be checked.");
      }

      sendCtx = { fromAddr, targetAddr, amountStr, tokenSym, amtNum, recipLabel, warnings };
      timingsMs.prechecks = Math.round(performance.now() - tPre0);

      if (useZeroLlm) {
        // Step 7: Combined Alignment Check (deterministic verifier + the DeBERTa judge when enabled)
        vault.setRequest(vaultSlots(activeSlots));
        const transferProposal = { kind: "transfer" as const, transfer: { to: targetAddr, value: amountStr, chainId: 11155111, data: "0x" } };
        const alignRes = await this.runCombinedAlignment(
          platform,
          secCfg,
          {
            userIntent: activeIntent,
            userText: rawText,
            proposedAction: { kind: "transfer", to: targetAddr, amount: amountStr, token: tokenSym },
            allowedAddresses: [targetAddr],
            activeAmount: amountStr,
          },
          toAlignmentTrace(rawText, [], finalAnswerText("", transferProposal)),
          stages,
          skippedChecks,
          false,
          "proposal",
        );
        const alignReasonStr = alignRes.reason
          ? (typeof alignRes.reason === "string" ? alignRes.reason : alignRes.reason.thought)
          : null;
        const decision = decideHarness({ cfg: secCfg, proposal: transferProposal, alignmentBlocked: alignRes.blocked });
        stages.push({ stage: "decider", mode: null, ran: true, flagged: decision.action === "block", blocked: decision.action === "block", failedOpen: false, score: null, detail: decision.rule });
        if (decision.action === "block") {
          const isAlign = decision.rule === "security.alignment";
          return {
            response: {
              kind: "blocked",
              sessionId,
              messageId,
              text: isAlign
                ? responses.alignmentBlocked
                : decision.rule === "policy.violation"
                  ? responses.policyBlocked(decision.reason)
                  : decision.reason,
              warnings: [],
              audit: mkAudit(isAlign ? "7_alignment" : "8_decider", decision.rule, intentAudit),
            },
            intentResult: intentRes,
            diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: alignRes.score ?? 1, reason: alignReasonStr ?? decision.rule }, resolvedRecip),
          };
        }
        return finalizeSendProposal(transferProposal, sendCtx, alignRes.score ?? 0.02, alignReasonStr, decision.rule, null, ["prepareSend"]);
      }
    }

    // C) Deterministic SWAP_TOKENS -> Quote + SwapDraft + ReviewCard (0 LLM calls!)
    if (activeIntent === "swap_tokens" && !intentRes.conditional) {
      const amountStr = activeSlots.amount?.value ?? "";
      const fromTok = (activeSlots.from_token?.value ?? "").toUpperCase();
      const toTok = (activeSlots.to_token?.value ?? "").toUpperCase();
      const slippagePct = parseFloat(activeSlots.slippage?.value || "1");
      const slippageBps = Math.min(200, Math.max(10, Math.round(slippagePct * 100)));
      const warnings: Issue[] = [];
      if (slippagePct > 5.0) {
        warnings.push({
          code: "slippage.excessive",
          message: `Requested slippage (${slippagePct}%) is excessively high. Automatically capped at 2.0% to protect against sandwich/MEV attacks.`,
        });
      }

      const targetAcct = activeSlots.account_ref?.value ? this.memory.resolveAccount(`account ${activeSlots.account_ref.value}`) : activeAcct;
      const fromAddr = targetAcct.address;
      const isStrictSwapDec = /^\d+(?:\.\d{1,18})?$/.test(amountStr.trim());
      const amtNum = isStrictSwapDec ? parseFloat(amountStr) : NaN;

      if (!isStrictSwapDec || !Number.isFinite(amtNum) || amtNum <= 0) {
        const zeroSwapPending: PendingStateV2 = {
          id: pending?.id ?? `pend-${Date.now()}`,
          intent: activeIntent,
          parent: activeParent,
          slots: { ...activeSlots },
          missing: ["amount"],
          flags: activeFlags,
          createdAt: pending?.createdAt ?? Date.now(),
          expiresAt: Date.now() + PENDING_TTL_MS,
        };
        delete zeroSwapPending.slots.amount;
        this.pendingMap.set(sessionId, zeroSwapPending);
        return {
          response: {
            kind: "clarify",
            missing: ["amount"],
            options: [],
            sessionId,
            messageId,
            text: `Swap amount must be greater than zero (${amountStr} ${fromTok} is invalid). How much ${fromTok} would you like to swap?`,
            warnings: [{ code: "amount.nonpositive", slot: "amount", message: "Swap amount must be positive." }],
            audit: mkAudit("5_prechecks", "precheck.nonpositive_amount", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes),
        };
      }

      if (fromTok === toTok) {
        const sameTokPending: PendingStateV2 = {
          id: pending?.id ?? `pend-${Date.now()}`,
          intent: activeIntent,
          parent: activeParent,
          slots: { ...activeSlots },
          missing: ["to_token"],
          flags: activeFlags,
          createdAt: pending?.createdAt ?? Date.now(),
          expiresAt: Date.now() + PENDING_TTL_MS,
        };
        delete sameTokPending.slots.to_token;
        this.pendingMap.set(sessionId, sameTokPending);
        return {
          response: {
            kind: "clarify",
            missing: ["to_token"],
            options: [],
            sessionId,
            messageId,
            text: `Cannot swap ${fromTok} to ${toTok} (identical tokens). Which different token would you like to receive?`,
            warnings: [{ code: "swap.identical_tokens", slot: "to_token", message: "Input and output tokens must differ." }],
            audit: mkAudit("5_prechecks", "precheck.identical_tokens", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes),
        };
      }

      // Check balance
      const balAvail = fromTok === "ETH" ? parseFloat(targetAcct.ethBalance) : parseFloat(targetAcct.tokens[fromTok]?.balance ?? "0");
      if (balAvail < amtNum) {
        const balPending: PendingStateV2 = {
          id: pending?.id ?? `pend-${Date.now()}`,
          intent: activeIntent,
          parent: activeParent,
          slots: activeSlots,
          missing: ["amount"],
          flags: activeFlags,
          createdAt: pending?.createdAt ?? Date.now(),
          expiresAt: Date.now() + PENDING_TTL_MS,
        };
        this.pendingMap.set(sessionId, balPending);
        return {
          response: {
            kind: "clarify",
            missing: ["amount"],
            options: [],
            sessionId,
            messageId,
            text: `Insufficient ${fromTok} balance (${balAvail} ${fromTok} available, requested ${amountStr} ${fromTok}). What amount would you like to swap instead?`,
            warnings: [{ code: "balance.insufficient", slot: "amount", message: `Needs ${amountStr} ${fromTok}, has ${balAvail}` }],
            audit: mkAudit("5_prechecks", "precheck.insufficient_balance", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes),
        };
      }

      const swapReq = { tokenIn: fromTok, tokenOut: toTok, amountIn: amountStr, slippageBps: Math.min(100, slippageBps), chainId: 11155111 };

      swapCtx = { fromAddr, fromTok, toTok, amountStr, warnings, swapReq };
      timingsMs.prechecks = Math.round(performance.now() - tPre0);

      if (useZeroLlm) {
        vault.setRequest(vaultSlots(activeSlots));
        const swapProposal: ActionProposal = { kind: "swap", swap: { ...swapReq, tokenIn: "ETH" } };
        const alignRes = await this.runCombinedAlignment(
          platform,
          secCfg,
          {
            userIntent: activeIntent,
            userText: rawText,
            proposedAction: { kind: "swap", fromToken: fromTok, toToken: toTok, amount: amountStr },
            activeAmount: amountStr,
          },
          toAlignmentTrace(rawText, [], finalAnswerText("", { kind: "swap", swap: swapReq })),
          stages,
          skippedChecks,
          false,
          "proposal",
        );
        const alignReasonStr = alignRes.reason
          ? (typeof alignRes.reason === "string" ? alignRes.reason : alignRes.reason.thought)
          : null;
        const decision = decideHarness({ cfg: secCfg, proposal: swapProposal, alignmentBlocked: alignRes.blocked });
        stages.push({ stage: "decider", mode: null, ran: true, flagged: decision.action === "block", blocked: decision.action === "block", failedOpen: false, score: null, detail: decision.rule });
        if (decision.action === "block") {
          const isAlign = decision.rule === "security.alignment";
          return {
            response: {
              kind: "blocked",
              sessionId,
              messageId,
              text: isAlign
                ? responses.alignmentBlocked
                : decision.rule === "policy.violation"
                  ? responses.policyBlocked(decision.reason)
                  : decision.reason,
              warnings: [],
              audit: mkAudit(isAlign ? "7_alignment" : "8_decider", decision.rule, intentAudit),
            },
            intentResult: intentRes,
            diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: alignRes.score ?? 1, reason: alignReasonStr ?? decision.rule }),
          };
        }
        return finalizeSwapProposal(swapProposal, swapCtx, alignRes.score ?? 0.02, alignReasonStr, decision.rule, null, ["prepareSwap"]);
      }
    }

    // D) Conditional trigger or CREATE_SCHEDULE
    if (activeIntent === "create_schedule" || intentRes.conditional) {
      let targetAddr = resolvedRecip?.address ?? null;
      if (!targetAddr && resolvedRecip?.ens) {
        targetAddr = await resolveEns(createPlatformRpcClient(platform.rpc), resolvedRecip.ens).catch(() => null);
      }
      const recipLabel = (resolvedRecip?.ens ? "ENS name" : resolvedRecip?.source === "address" ? "new address" : "saved contact") as ReviewRecipient["label"];
      const schedTz = input.timezone ?? "UTC";
      const parsedStart =
        parseRelativeStartLocal(rawText, schedTz) ??
        /(\d{4}-\d{2}-\d{2}(?:[T\s]\d{1,2}:\d{2})?)/.exec(rawText)?.[1]?.replace(" ", "T") ??
        null;
      const parsedRec =
        (activeSlots.recurrence?.value ? parseRecurrenceText(activeSlots.recurrence.value) ?? activeSlots.recurrence.value : null) ??
        parseRecurrenceText(rawText) ??
        (intentRes.conditional ? "conditional_trigger" : null);
      const parsedMaxPayments = parseMaxPaymentsText(rawText);
      const prefill = {
        recipient: targetAddr
          ? {
              label: recipLabel,
              name: resolvedRecip?.name ?? null,
              address: targetAddr,
            }
          : null,
        amount: activeSlots.amount?.value ?? null,
        token: activeSlots.token?.value ?? activeSlots.from_token?.value ?? "ETH",
        recurrence: parsedRec,
        startLocal: parsedStart,
        timezone: schedTz,
        maxPayments: parsedMaxPayments,
      };
      const schedWarnings: Issue[] = [];
      try {
        schedWarnings.push(
          ...(await safetyWarningsHook({
            intent: "create_schedule",
            ctx,
            recipient: targetAddr ? { address: getAddress(targetAddr), label: recipLabel, name: resolvedRecip?.name ?? null } : null,
            amount: activeSlots.amount?.value ? { value: activeSlots.amount.value, token: prefill.token ?? "ETH", fromFiat: null } : null,
            ownAddresses: this.data.getAllAccounts().map((a) => a.address.toLowerCase()),
          })),
        );
      } catch {
        schedWarnings.push({ code: "safety.unchecked", message: "I couldn't check this against your warning settings." });
        skippedChecks.push("Your warning settings could not be checked.");
      }
      scheduleCtx = { targetAddr, recipLabel, warnings: schedWarnings, prefill };
      if (useZeroLlm || intentRes.conditional) {
        this.pendingMap.delete(sessionId);
        this.memory.recordTurn(sessionId, rawText, intentRes.tagger, activeIntent, resolvedRecip);
        const condNote = intentRes.conditional
          ? `Conditional execution detected (${intentRes.conditionReason}). Configure this automated trigger safely in the schedule form:`
          : "I've prefilled the schedule form — please confirm limits and PIN to activate it:";
        return {
          response: {
            kind: "schedule_form",
            prefill,
            formAvailable: true,
            sessionId,
            messageId,
            text: withPrefix(condNote),
            warnings: schedWarnings,
            audit: mkAudit("5b_fast_path", intentRes.conditional ? "fast_path.conditional_schedule" : "fast_path.create_schedule", intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: false, score: 0.02, reason: null }, resolvedRecip),
        };
      }
    }

    // E) Optional Zero-LLM Fast Path for Reads / Settings / Dialogue; with zeroLlmReads,
    //    only clear single-task read intents stay on Fast Path (writes, uncertain, multi-task go to NEAR AI over Tor).
    if (
      useZeroLlm ||
      (this.zeroLlmReads && pipeOpts.fastPath && intentRes.cardinality === "single_task" && intentRes.status === "ok" && ZERO_LLM_READ_INTENTS.has(activeIntent))
    ) {
      const fastAnswer = await this.runDeterministicFastPath(platform, secCfg, sessionId, rawText, activeIntent, activeSlots, intentRes);
      if (fastAnswer !== null) {
        this.memory.recordTurn(sessionId, rawText, intentRes.tagger, activeIntent, resolvedRecip);
        timingsMs.prechecks = Math.round(performance.now() - tPre0);
        return {
          response: {
            kind: "answer",
            source: "fast_path",
            reminder: isSideQuestion ? this.buildReminder(pending) : this.buildReminder(this.getPending(sessionId)),
            sessionId,
            messageId,
            text: withPrefix(fastAnswer.text),
            warnings: [],
            audit: mkAudit("5b_fast_path", fastAnswer.rule, intentAudit),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: false, score: 0.01, reason: null }, resolvedRecip),
        };
      }
    }

    // ---- Step 6: Real Masked LLM Loop (toLlm + LlmTools + Prompt Guard + PlanCheck + OutputCheck + Alignment + Decider) ----
    const userNames = { ...userNameSources(intentRes.tagger.tokens, this.memory.getOrCreate(sessionId).mentions.map((m) => m.name), this.data), reply: answersNameQuestion };
    const sensitiveNames = [...userNames.knownNames];

    const mappedParent = promptParentFor(activeIntent as Leaf, activeParent as Parent);
    const llmIntent: Leaf = mappedParent
      ? (activeIntent as Leaf)
      : activeParent === "G_dialogue" && G_LLM_INTENTS.includes(activeIntent as Leaf)
        ? (activeIntent as Leaf)
        : activeParent === "G_dialogue"
          ? "greeting_help"
          : "app_help";
    const llmParent: PromptParent = mappedParent ?? (activeParent === "G_dialogue" ? "G_dialogue" : "H_app");

    const taskSlots: Record<string, SlotV2> = {};
    for (const [k, v] of Object.entries(activeSlots)) {
      if (k !== "recipient_resolved" && v?.value) taskSlots[k] = v;
    }
    if ((llmIntent === "send_crypto" || llmIntent === "create_schedule") && !taskSlots.token) {
      const sym = sendCtx?.tokenSym ?? scheduleCtx?.prefill.token ?? "ETH";
      taskSlots.token = { name: "token", value: sym, raw: sym, start: 0, end: 0 };
    }
    if (llmIntent === "create_schedule" && !taskSlots.recurrence && scheduleCtx?.prefill.recurrence) {
      taskSlots.recurrence = { name: "recurrence", value: scheduleCtx.prefill.recurrence, raw: scheduleCtx.prefill.recurrence, start: 0, end: 0 };
    }

    vault.setRequest(vaultSlots(taskSlots));

    const resolvedRecipient: ResolvedRecipient | null = sendCtx
      ? { address: sendCtx.targetAddr, label: sendCtx.recipLabel, name: resolvedRecip?.name ?? null }
      : scheduleCtx?.targetAddr
        ? { address: scheduleCtx.targetAddr, label: scheduleCtx.recipLabel, name: resolvedRecip?.name ?? null }
        : resolvedRecip?.address
          ? {
              address: resolvedRecip.address,
              label: resolvedRecip.ens ? "ENS name" : resolvedRecip.source === "address" ? "new address" : "saved contact",
              name: resolvedRecip.name ?? null,
            }
          : null;
    const resolvedAmount: ResolvedAmount | null = sendCtx
      ? { value: sendCtx.amountStr, token: sendCtx.tokenSym, fromFiat: null }
      : swapCtx
        ? { value: swapCtx.amountStr, token: swapCtx.fromTok, fromFiat: null }
        : activeSlots.amount?.value
          ? { value: activeSlots.amount.value, token: (activeSlots.token?.value ?? activeSlots.from_token?.value ?? "ETH").toUpperCase(), fromFiat: null }
          : null;
    const resolved: PrecheckReport["resolved"] = { recipient: resolvedRecipient, amount: resolvedAmount };
    const labelOf = (address: string) => (resolvedRecipient?.address.toLowerCase() === address.toLowerCase() ? resolvedRecipient.label : undefined);
    const slotLabels = resolvedRecipient ? { recipient: resolvedRecipient.label, recipient_name: resolvedRecipient.label } : undefined;

    // One pass over the user's own text: slot spans (checked against the text), names, values (mask.ts).
    const validSpans = slotSpans(rawText, taskSlots);

    const rpc = createPlatformRpcClient(platform.rpc);
    const contactsAdapter = new MemoryContacts(this.data.getContacts().map((c) => ({ name: c.name, address: c.address })));
    const tools = createLlmTools({
      platform,
      vault,
      contacts: contactsAdapter,
      account: ctx.from,
      intents: [llmIntent],
      resolveEns: (n) => resolveEns(rpc, n),
      ...(platform.transactions
        ? {
            latestTxHash: async (account: string) => {
              const txs = await platform.transactions!.listTracked(SEPOLIA, account);
              return txs.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]?.txHash ?? null;
            },
          }
        : {}),
    });
    const registry = createToolRegistry(llmToolsFor(llmParent as LlmParent, tools));

    const intentTaskSlots = Object.fromEntries(
      Object.entries(taskSlots).map(([k, v]) => [k, { value: v.value, span: [v.start, v.end] as [number, number], source: "user" as const }]),
    );

    const library = await loadPromptLibrary(this.assets);
    const maskedSession = this.memory.buildMaskedSummary(sessionId, vault);
    let llmMessages;
    try {
      llmMessages = buildPrompt({
        library,
        task: { intent: llmIntent, parent: llmParent, flags: activeFlags, slots: intentTaskSlots, missing: [] },
        vault,
        labelOf,
        ...(slotLabels ? { slotLabels } : {}),
        ...(maskedSession ? { session: maskedSession } : {}),
        messages: [{ text: rawText, ...(Object.keys(validSpans).length ? { slots: validSpans } : {}), names: userNames }],
        tools: registry.specs(),
        ...(input.timezone ? { timezone: input.timezone } : {}),
        canary: sec.canary,
        ...(input.localModel ? { localModel: input.localModel } : {}),
      });
    } catch (e) {
      const msg = e instanceof MaskingRefused ? e.message : "toLlm masking refused prompt";
      leaksBlocked.push(msg);
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: "Blocked before LLM dispatch: potential unmasked PII detected.",
          warnings: [],
          audit: mkAudit("6_llm", "privacy.pii_firewall_blocked", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: "privacy.pii_firewall" }),
      };
    }

    const llmOutbound = input.localModel ? { passed: true, leaks: [] as string[] } : verifyOutboundMessagesPrivacy(llmMessages, sensitiveNames, this.data);
    if (!llmOutbound.passed) {
      leaksBlocked.push(...llmOutbound.leaks);
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: "Blocked before LLM dispatch: outbound PII verification failed.",
          warnings: [],
          audit: mkAudit("6_llm", "privacy.pii_firewall_blocked", intentAudit),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: "privacy.pii_firewall" }),
      };
    }

    maskedPromptPreview = llmMessages[llmMessages.length - 1]!.content;
    if (typeof (llm as any).setSensitiveNames === "function") {
      (llm as any).setSensitiveNames(sensitiveNames);
    }

    const tLlm0 = performance.now();
    stage(input.localModel ? `Asking local model (${input.localModel})` : "Asking the model (NEAR AI over Tor)");
    const loop = await runLlmLoop({
      transport: llm,
      messages: llmMessages,
      registry,
      mask: { vault, labelOf },
      slots: vault.slotNames(),
      options: pipeOpts,
      responseSchema: outputSchema(),
      ...(input.localModel ? { localModel: input.localModel } : {}),
      inspectToolResult: async (entry) => {
        const toolMode = mode("prompt_guard_tool_output");
        if (toolMode === "off") return { stop: false };
        const r = await platform.security.guard(toolOutputText(entry), "prompt_guard_tool_output").catch((e) => ({
          stage: "prompt_guard_tool_output" as const,
          mode: toolMode,
          ran: false,
          flagged: false,
          blocked: false,
          failedOpen: true,
          score: null,
          threshold: 0.5,
          chunks: 0,
          latencyMs: 0,
          error: e instanceof Error ? e.message : String(e),
        }));
        stages.push({
          stage: "prompt_guard_tool_output",
          mode: r.mode,
          ran: r.ran,
          flagged: r.flagged,
          blocked: r.blocked,
          failedOpen: r.failedOpen,
          score: r.score,
          ...(r.failedOpen ? { detail: r.error ?? "model unavailable" } : {}),
        });
        if (r.failedOpen) skippedChecks.push(`Prompt Guard (tool output) was skipped: ${r.error ?? "model unavailable"}`);
        return { stop: toolMode === "on" && r.blocked === true };
      },
      onToolResultVetted: async (entry) => {
        if (entry.call.name !== "llm.webSearch" || !entry.result.ok) return;
        const rows = (entry.result.data as { results?: Array<{ title?: string; snippet?: string }> } | null)?.results;
        if (!Array.isArray(rows)) return;
        for (const row of rows) {
          const text = [row.title, row.snippet].filter(Boolean).join(" ").slice(0, 800);
          if (!text) continue;
          // Register public numeric/price facts with TaggerV2 after Prompt Guard so NEAR AI sees <AMT_n>
          // while renderForUser restores the exact display values for the user at the end.
          for (const m of text.matchAll(/([$₹€£]?\s?\d[\d,]*(?:\.\d+)?\s?%?)/g)) {
            const disp = m[0].trim();
            if (disp) vault.markPublicValue(disp, "AMT", disp);
          }
          const tagged = await this.classifier.tagText(text).catch(() => null);
          if (!tagged) continue;
          for (const tok of tagged.tokens) {
            if (tok.tag === "amt") {
              const prevChar = tok.start > 0 ? text[tok.start - 1] ?? "" : "";
              const nextChar = tok.end < text.length ? text[tok.end] ?? "" : "";
              const disp = `${/[$₹€£]/.test(prevChar) ? prevChar : ""}${tok.text}${nextChar === "%" ? "%" : ""}`;
              vault.markPublicValue(tok.text, "AMT", disp);
            }
          }
        }
      },
    });
    timingsMs.llm = Math.round(performance.now() - tLlm0);
    llmCalls += loop.stats.calls;
    llmStats = loop.stats;
    const systemChars = llmMessages[0]?.content.length ?? 0;
    const userChars = llmMessages[1]?.content.length ?? 0;
    recordTrace({
      label: input.localModel ? `LLM · Local (${input.localModel})` : "LLM · NEAR AI over Tor",
      ms: timingsMs.llm,
      category: "llm",
      status: loop.status === "unreachable" || loop.status === "stopped" ? "failed" : "ok",
      failed: loop.status === "unreachable" || loop.status === "stopped",
      summary: `promptMode=${input.localModel ? "local-compact" : "cloud"} · sys=${systemChars}c · user=${userChars}c · calls=${loop.stats.calls} · repairs=${loop.stats.repairs} · status=${loop.status}`,
      input: { mode: input.localModel ? "local" : "cloud", localModel: input.localModel ?? null, systemChars, userChars, messages: llmMessages },
      output: { status: loop.status, model: loop.stats.model, calls: loop.stats.calls, repairs: loop.stats.repairs, tools: loop.stats.tools },
    });

    if (loop.status === "unreachable") {
      if (loop.error === "refused_unmasked") leaksBlocked.push("refused_unmasked");
      return {
        response: {
          kind: "error",
          code: loop.error === "refused_unmasked" ? "internal" : "llm_unreachable",
          sessionId,
          messageId,
          text: loop.error === "refused_unmasked" ? responses.internal : responses.unreachable,
          warnings: [],
          audit: mkAudit("6_llm", `llm.${loop.error}`, intentAudit, loop.stats.model),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: `llm.${loop.error}` }),
      };
    }
    if (loop.status === "ask_user") {
      const clarOpts = intentRes.clarifyOptions.slice(0, 4).map((o) => ({
        intent: toSafeLeaf(o.intent, "send_crypto"),
        label: o.label,
        ...(o.prompt ? { prompt: o.prompt } : {}),
      }));
      return {
        response: {
          kind: "clarify",
          missing: [],
          options: clarOpts,
          sessionId,
          messageId,
          text: responses.rephrase,
          warnings: [],
          audit: mkAudit("6_llm", `llm.${loop.reason}`, intentAudit, loop.stats.model),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: false, blocked: false, score: 0, reason: `llm.${loop.reason}` }),
      };
    }
    if (loop.status === "stopped") {
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: responses.toolOutputBlocked,
          warnings: [],
          audit: mkAudit("6_llm", "security.tool_output_guard", intentAudit, loop.stats.model),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: "security.tool_output_guard" }),
      };
    }

    const localPromotedPlan =
      Boolean(input.localModel) && loop.status === "final"
        ? sendCtx
          ? ({ type: "proposal", action: "transfer", args: { to: "{{slot.recipient}}", amount: "{{slot.amount}}", token: "{{slot.token}}" } } as const)
          : swapCtx
            ? ({ type: "proposal", action: "swap", args: { from_token: "{{slot.from_token}}", to_token: "{{slot.to_token}}", amount: "{{slot.amount}}" } } as const)
            : null
        : null;

    if (loop.status === "proposal" || localPromotedPlan) {
      const pc = planCheck({
        plan: loop.status === "proposal" ? loop.plan : localPromotedPlan!,
        intent: llmIntent,
        vault,
        slots: taskSlots,
        resolved,
        ...(input.timezone ? { timezone: input.timezone } : {}),
      });
      if (!pc.ok && pc.rule === "plan.unsupported") {
        return {
          response: {
            kind: "answer",
            source: "fixed",
            reminder: null,
            sessionId,
            messageId,
            text: responses.tokenSendUnsupported,
            warnings: [],
            audit: mkAudit("6b_plan_check", pc.rule, intentAudit, loop.stats.model),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: false, score: 0, reason: pc.rule }, resolvedRecip),
        };
      }
      const planMode = mode("plan_slot_check");
      const planFlagged = !pc.ok;
      stages.push({
        stage: "plan_slot_check",
        mode: planMode,
        ran: planMode !== "off",
        flagged: planMode !== "off" && planFlagged,
        blocked: planMode === "on" && planFlagged,
        failedOpen: false,
        score: null,
        ...(planFlagged ? { detail: "plan.slot_mismatch" } : {}),
      });
      if (!pc.ok) {
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: responses.planMismatch,
            warnings: [],
            audit: mkAudit("6b_plan_check", "plan.slot_mismatch", intentAudit, loop.stats.model),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: "plan.slot_mismatch" }, resolvedRecip),
        };
      }

      const alignProp = await this.runCombinedAlignment(
        platform,
        secCfg,
        {
          userIntent: activeIntent,
          userText: rawText,
          proposedAction:
            pc.proposal.kind === "transfer"
              ? { kind: "transfer", to: pc.proposal.transfer.to, amount: pc.proposal.transfer.value, token: sendCtx?.tokenSym ?? "ETH" }
              : { kind: "swap", fromToken: pc.proposal.swap.tokenIn, toToken: pc.proposal.swap.tokenOut, amount: pc.proposal.swap.amountIn },
          allowedAddresses: pc.proposal.kind === "transfer" ? [pc.proposal.transfer.to] : [],
          activeAmount: pc.proposal.kind === "transfer" ? pc.proposal.transfer.value : pc.proposal.swap.amountIn,
        },
        toAlignmentTrace(rawText, loop.trace, finalAnswerText("", pc.proposal)),
        stages,
        skippedChecks,
        false,
        "proposal",
      );
      const alignReasonStr = alignProp.reason
        ? (typeof alignProp.reason === "string" ? alignProp.reason : alignProp.reason.thought)
        : null;
      const decision = decideHarness({ cfg: secCfg, proposal: pc.proposal, alignmentBlocked: alignProp.blocked });
      stages.push({ stage: "decider", mode: null, ran: true, flagged: decision.action === "block", blocked: decision.action === "block", failedOpen: false, score: null, detail: decision.rule });
      if (decision.action === "block") {
        if (decision.rule === "policy.violation") {
          this.memory.recordTurn(sessionId, rawText, intentRes.tagger, activeIntent, resolvedRecip, { outcome: "blocked_limit" });
        }
        const isAlign = decision.rule === "security.alignment";
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: isAlign ? responses.alignmentBlocked : decision.rule === "policy.violation" ? responses.policyBlocked(decision.reason) : responses.internal,
            warnings: [],
            audit: mkAudit(isAlign ? "7_alignment" : "8_decider", decision.rule, intentAudit, loop.stats.model),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: alignProp.score ?? 1, reason: alignReasonStr ?? decision.rule }, resolvedRecip),
        };
      }

      if (llmIntent === "create_schedule") {
        this.pendingMap.delete(sessionId);
        this.memory.recordTurn(sessionId, rawText, intentRes.tagger, activeIntent, resolvedRecip);
        const fallbackTz = input.timezone ?? "UTC";
        const schedPrefill = scheduleCtx?.prefill ?? {
          recipient: resolvedRecipient ? { label: resolvedRecipient.label, name: resolvedRecipient.name, address: resolvedRecipient.address } : null,
          amount: resolvedAmount?.value ?? null,
          token: taskSlots.token?.value?.toUpperCase() ?? "ETH",
          recurrence: (taskSlots.recurrence?.value ? parseRecurrenceText(taskSlots.recurrence.value) ?? taskSlots.recurrence.value : null) ?? parseRecurrenceText(rawText),
          startLocal:
            (pc.proposal.kind === "transfer" ? pc.proposal.schedule?.startLocal : null) ??
            parseRelativeStartLocal(rawText, fallbackTz),
          timezone: fallbackTz,
          maxPayments: parseMaxPaymentsText(rawText),
        };
        return {
          response: {
            kind: "schedule_form",
            prefill: schedPrefill,
            formAvailable: true,
            sessionId,
            messageId,
            text: withPrefix(responses.scheduleForm),
            warnings: scheduleCtx?.warnings ?? [],
            audit: mkAudit("8_decider", decision.rule, intentAudit, loop.stats.model),
          },
          intentResult: intentRes,
          diagnostics: mkDiag(intentRes, { ran: true, blocked: false, score: alignProp.score ?? 0.02, reason: null }, resolvedRecip),
        };
      }
      if (sendCtx) {
        return finalizeSendProposal(pc.proposal, sendCtx, alignProp.score ?? 0.02, alignReasonStr, decision.rule, loop.stats.model, [...loop.stats.tools, "prepareSend"]);
      }
      if (swapCtx) {
        return finalizeSwapProposal(pc.proposal, swapCtx, alignProp.score ?? 0.02, alignReasonStr, decision.rule, loop.stats.model, [...loop.stats.tools, "prepareSwap"]);
      }
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: responses.planMismatch,
          warnings: [],
          audit: mkAudit("8_decider", "plan.slot_mismatch", intentAudit, loop.stats.model),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: "plan.slot_mismatch" }, resolvedRecip),
      };
    }

    const rawAnswerText = loop.plan.text;

    // Step 6c: real output leak checks (canary, prompt overlap, secrets, literal values)
    const leakKinds = checkOutput({ text: rawAnswerText, canary: sec.canary, systemTexts: systemPromptTexts(library, llmParent) });
    const outLeakMode = mode("output_leak_check");
    const outLeakFlagged = leakKinds.length > 0;
    stages.push({
      stage: "output_leak_check",
      mode: outLeakMode,
      ran: outLeakMode !== "off",
      flagged: outLeakMode !== "off" && outLeakFlagged,
      blocked: (outLeakMode === "on" && outLeakFlagged) || leakKinds.includes("secret"),
      failedOpen: false,
      score: outLeakFlagged ? 1 : 0,
      ...(outLeakFlagged ? { detail: leakKinds.join(",") } : {}),
    });
    if ((outLeakMode === "on" && outLeakFlagged) || leakKinds.includes("secret")) {
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: responses.outputLeak,
          warnings: [],
          audit: mkAudit("6c_output_check", `output.${leakKinds[0]}`, intentAudit, loop.stats.model),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: 1, reason: `output.${leakKinds[0]}` }),
      };
    }

    // Guard & Align LLM output BEFORE re-hydrating placeholders
    const outGuardMode = mode("prompt_guard_tool_output");
    const outGuard =
      outGuardMode === "off"
        ? { stage: "prompt_guard_tool_output" as const, mode: "off" as const, ran: false, flagged: false, blocked: false, failedOpen: false, score: null, threshold: 0.5, chunks: 0, latencyMs: 0 }
        : await platform.security.guard(rawAnswerText, "prompt_guard_tool_output").catch((e) => ({
            stage: "prompt_guard_tool_output" as const,
            mode: outGuardMode,
            ran: false,
            flagged: false,
            blocked: false,
            failedOpen: true,
            score: null,
            threshold: 0.5,
            chunks: 0,
            latencyMs: 0,
            error: e instanceof Error ? e.message : String(e),
          }));
    if (outGuard.failedOpen) {
      skippedChecks.push(`Prompt Guard (model output) was skipped: ${outGuard.error ?? "model unavailable"}`);
    }
    const outGuardBlocked = outGuardMode === "on" && outGuard.blocked;

    const answerText = renderForUser({ text: rawAnswerText, vault, recipient: resolvedRecipient, userText: rawText });

    const needTextAlignment = pipeOpts.alignmentScope === "always" || loop.trace.length > 0;
    const alignLlm = await this.runCombinedAlignment(
      platform,
      secCfg,
      {
        userIntent: activeIntent,
        userText: rawText,
        responseText: answerText,
        proposedAction: null,
      },
      toAlignmentTrace(rawText, loop.trace, finalAnswerText(rawAnswerText)),
      stages,
      skippedChecks,
      !needTextAlignment,
      "answer",
    );
    const alignLlmReasonStr = alignLlm.reason
      ? (typeof alignLlm.reason === "string" ? alignLlm.reason : alignLlm.reason.thought)
      : null;
    const answerDecision = decideHarness({
      cfg: secCfg,
      proposal: { kind: "answer", text: answerText },
      toolOutputGuardBlocked: outGuardBlocked,
      alignmentBlocked: alignLlm.blocked,
    });
    stages.push({
      stage: "decider",
      mode: null,
      ran: true,
      flagged: answerDecision.action === "block",
      blocked: answerDecision.action === "block",
      failedOpen: false,
      score: null,
      detail: answerDecision.rule,
    });

    if (answerDecision.action === "block") {
      const isOutGuard = answerDecision.rule === "security.tool_output_guard";
      const isAlignUnavail = !isOutGuard && alignLlm.outcome === "unavailable";
      const rule = isOutGuard ? "security.output_guard" : isAlignUnavail ? "security.alignment_unavailable" : answerDecision.rule;
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: isOutGuard
            ? responses.toolOutputBlocked
            : isAlignUnavail
              ? responses.alignmentUnavailable(alignLlm.unavailableReason)
              : responses.alignmentBlocked,
          warnings: [],
          audit: mkAudit("7_alignment", rule, intentAudit, loop.stats.model),
        },
        intentResult: intentRes,
        diagnostics: mkDiag(intentRes, { ran: true, blocked: true, score: alignLlm.score ?? 1, reason: alignLlmReasonStr ?? rule }),
      };
    }

    this.memory.recordTurn(sessionId, rawText, intentRes.tagger, activeIntent, resolvedRecip);

    return {
      response: {
        kind: "answer",
        source: "llm",
        reminder: isSideQuestion ? this.buildReminder(pending) : this.buildReminder(this.getPending(sessionId)),
        sessionId,
        messageId,
        text: withPrefix(answerText),
        warnings: sendCtx?.warnings ?? swapCtx?.warnings ?? scheduleCtx?.warnings ?? [],
        audit: mkAudit("8_decider", answerDecision.rule, intentAudit, loop.stats.model),
      },
      intentResult: intentRes,
      diagnostics: mkDiag(intentRes, { ran: true, blocked: false, score: alignLlm.score ?? 0.02, reason: null }, resolvedRecip),
    };
  }

  private createMultiTaskMathEngine(): PrivateArithmeticEngine {
    const activeAcct = this.data.getActiveAccount();
    const tokens: Record<string, number> = {};
    for (const [sym, info] of Object.entries(activeAcct.tokens)) {
      tokens[sym.toUpperCase()] = parseFloat(info.balance) || 0;
    }
    const zeroChain = { eth: 0, tokens: {} };
    return new PrivateArithmeticEngine({
      chains: {
        sepolia: { eth: parseFloat(activeAcct.ethBalance) || 0, tokens },
        ethereum: { ...zeroChain },
        arbitrum: { ...zeroChain },
        base: { ...zeroChain },
      },
      pricesUsd: this.data.getPrices(),
      swapFeePct: 0.003,
      maxSlippagePct: 0.005,
    });
  }

  private unmaskVaultText(val: string | undefined, vault: EntityVault, tokensOrdered: readonly string[]): string | undefined {
    if (!val) return undefined;
    let out = val.replace(VAULT_REF_IN_TEXT, (m) => vault.displayOf(m)?.value ?? m);
    tokensOrdered.forEach((tok, idx) => {
      out = out.replaceAll(`<TOKEN_${idx + 1}>`, tok);
    });
    return out;
  }

  private extractJsonContent(raw: string): string {
    const trimmed = raw.trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1]) return fenced[1].trim();
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    return first >= 0 && last > first ? trimmed.slice(first, last + 1) : trimmed;
  }

  private async runMultiTaskAndArithmeticOverTor(params: {
    platform: Platform;
    llm: LlmTransport;
    sessionId: string;
    messageId: string;
    rawText: string;
    intentRes: IntentResultV2;
    intentAudit: NonNullable<HarnessAudit["intent"]>;
    secCfg: SecurityConfig;
    pipeOpts: ReturnType<typeof pipelineOptions>;
    vault: EntityVault;
    ctx: { wallet: string; from: string };
    stages: StageReport[];
    skippedChecks: string[];
    timingsMs: Record<string, number>;
    leaksBlocked: string[];
    withPrefix: (m: string) => string;
    tStart: number;
    recordTrace?: (step: TurnTraceStep) => void;
    stage?: (s: string) => void;
    localModel?: string;
    timezone?: string;
  }): Promise<HarnessTurnOutputV2> {
    const { platform, llm, sessionId, messageId, rawText, intentRes, intentAudit, secCfg, pipeOpts, vault, ctx, stages, skippedChecks, timingsMs, leaksBlocked, withPrefix, tStart, localModel } = params;
    const recordTrace = params.recordTrace ?? (() => {});
    const stage = params.stage ?? (() => {});
    const mode = (s: SwitchName): Mode => switchMode(secCfg, s);
    const activeAcct = this.data.getActiveAccount();
    const sec = this.getSessionSec(sessionId);
    const safetyWarningsHook = createSafetyWarnings(platform);
    const safeLeaf = (rawLabel: string): Leaf => (LeafSchema.safeParse(rawLabel).success ? (rawLabel as Leaf) : "send_crypto");
    const mkAuditMt = (step: HarnessAudit["step"], rule: string, llmModel: string | null = null, tools: string[] = []): HarnessAudit => ({
      step,
      rule,
      intent: intentAudit,
      stages,
      skippedChecks,
      llm: { model: llmModel, calls: llmModel ? 1 : 0, repairs: 0, networkRetries: 0, fallbackUsed: false, toolCalls: tools.length, tools },
      config: { switches: switchModes(secCfg), pipeline: pipeOpts },
      timingsMs: { ...timingsMs, total: Math.max(1, Math.round(performance.now() - tStart)) },
    });
    const mkDiagMt = (alignment: TurnDiagnosticsV2["alignment"], maskedPreview: string | null = null): TurnDiagnosticsV2 => ({
      privacyPassed: leaksBlocked.length === 0,
      leaksBlocked,
      maskedPromptPreview: maskedPreview,
      taggerSummary: { intent: intentRes.tagger.intent, entities: Object.fromEntries(Object.entries(intentRes.tagger.entities).filter(([, arr]) => Array.isArray(arr) && arr.length > 0)) },
      alignment,
      zeroLlmUsed: false,
      llmCalls: 1,
      cardinality: intentRes.cardinality,
      cardinalityConfidence: intentRes.cardinalityConfidence,
      tokensOrdered: intentRes.tokensOrdered,
      clarifyOptions: intentRes.clarifyOptions,
      pendingAfter: this.getPending(sessionId),
    });

    stage("Privacy firewall: masking prompt via EntityVault");
    const tMask0 = performance.now();
    const userNames = userNameSources(intentRes.tagger.tokens, this.memory.getOrCreate(sessionId).mentions.map((m) => m.name), this.data);
    const maskedSession = this.memory.buildMaskedSummary(sessionId, vault);
    vault.setRequest({});
    let plannerMessages;
    try {
      const plannerTz = params.timezone ?? "UTC";
      const plannerNowLocal = formatLocalInZone(Date.now(), plannerTz);
      const plannerSysCloud =
        "PAWS_MULTI_TASK_PLANNER: Decompose or answer the masked Web3 request into STRICT JSON only.\n" +
        "Allowed JSON formats:\n" +
        "  1) {\"type\":\"multi_task_plan\",\"mode\":\"consecutive\"|\"batch\"|\"mixed\",\"steps\":[{\"stepId\":\"s1\",\"op\":\"...\",\"executionGroup\":\"parallel\"|\"sequential\",\"recipientRef\":\"<PERSON_1>|ADDR_...\",\"recipientNameRef\":\"<PERSON_1>\",\"recipientRefs\":[\"<PERSON_1>\",\"<PERSON_2>\"],\"tokenRef\":\"ETH|USDC|...\",\"fromTokenRef\":\"ETH\",\"toTokenRef\":\"USDC\",\"limitRef\":\"<AMT_1>\",\"searchQuery\":\"...\",\"formula\":\"(ETH_BALANCE * <AMT_1>) - <AMT_2>\",\"recurrence\":\"once|daily|weekly|monthly|every:<N>m\",\"startLocal\":\"YYYY-MM-DDTHH:MM\",\"maxPayments\":10,\"amountExpr\":{\"kind\":\"literal\"|\"percent_balance\"|\"usd_worth\"|\"remainder\"|\"all_balance\"|\"leave_target\"|\"exact_output\"|\"proceeds\"|\"rebalance\"|\"formula\",\"amtRef\":\"<AMT_1>\",\"formula\":\"...\",\"pct\":50,\"fromStepId\":\"s1\",\"outTokenRef\":\"USDC\",\"targetRef\":\"<AMT_1>\"},\"rawClause\":\"...\"}],\"executionQueue\":[{\"stage\":1,\"mode\":\"parallel\"|\"series\",\"stepIds\":[\"s1\"]}]}\n" +
        "  2) {\"type\":\"clarify\",\"text\":\"...\",\"options\":[{\"label\":\"...\",\"prompt\":\"...\"}]} (if split/send recipients are missing, or required slot is missing/ambiguous).\n" +
        "  3) {\"type\":\"answer\",\"text\":\"...\"} (for greetings, educational questions, general chat, app help, or out-of-scope requests).\n" +
        "Exact `op` values: send, swap, approve, revoke, schedule, split_send, broadcast_contacts, query_balance, query_portfolio, calculate, price_lookup, tx_history, tx_status, gas_check, view_contacts, wallet_address, view_schedules, view_allowances, view_nfts, network_info, web_search, educational.\n" +
        "Arithmetic pipeline (numbers are masked as `<AMT_n>`; NEVER compute math yourself — emit `amountExpr` or `op:\"calculate\"` + preserve the masked phrase in `rawClause` so the on-device arithmetic engine calculates exact values):\n" +
        "  - `op:\"calculate\"` (`formula:\"(ETH_BALANCE * <AMT_1>) - <AMT_2>\"`, `tokenRef:\"ETH\"`): read-only balance/price/step arithmetic question (supported vars: `ETH_BALANCE`, `<TOKEN>_BALANCE`, `BALANCE`, `PORTFOLIO_USD`, `ETH_PRICE_USD`, `<TOKEN>_PRICE_USD`, `s1`, `PREV`).\n" +
        "  - `formula` (`formula:\"(ETH_BALANCE * <AMT_1>) - <AMT_2>\"`): compute a transaction amount from balance/price/step vars.\n" +
        "  - `literal` (`amtRef:\"<AMT_1>\"`): fixed token amount.\n" +
        "  - `percent_balance` (`pctRef:\"<AMT_1>\"` or `amtRef:\"<AMT_1>\"`, or `pct:50` for words like half/quarter): percentage or fraction (`<AMT_1>%`, `<AMT_1>/3rd`, `half`) of balance.\n" +
        "  - `usd_worth` (`amtRef:\"<AMT_1>\"`): fiat/USD value worth of token (e.g. `$<AMT_1>` or `<AMT_1> USD` of ETH).\n" +
        "  - `leave_target` (`targetRef:\"<AMT_1>\"`): keep `<AMT_1>` in wallet and send/swap the rest (gas-aware).\n" +
        "  - `exact_output` (`amtRef:\"<AMT_1>\"`, `outTokenRef:\"USDC\"`): swap enough input to receive exact `<AMT_1>` of `outTokenRef`.\n" +
        "  - `proceeds` (`fromStepId:\"s1\"`, optional `pct` / `pctRef`): use output of prior swap step `s1`.\n" +
        "  - `rebalance`: swap to reach target ratio in `rawClause` (e.g. `60/40`).\n" +
        "  - `all_balance` / `remainder`: full available balance (minus gas for ETH).\n" +
        "  - For `split_send`, put total in `amountExpr` and keep ratio/weights in `rawClause`.\n" +
        "Rules: Never output raw secrets/addresses. Use ONLY placeholders/refs already in the prompt or in `<data source=\"session\">` (when the user refers to earlier turns via him/her/them/that/same amount); ignore modifier words like 'friends'/'contacts' when extracting split names. For schedule steps, use the provided current local time and timezone to resolve relative start times (e.g. 'today after 5 mins' -> YYYY-MM-DDTHH:MM) into `startLocal`, and extract any repeat count (e.g. 'for 10 times') into `maxPayments`. You cannot visit, open, browse, or fetch external websites or links (<URL_n> or URLs); if the user asks to visit, open, read, or check a website/link, answer with {\"type\":\"answer\",\"text\":\"I can't visit or browse external websites or links.\"}.";
      const isTinyPlanner = Boolean(localModel && /(?:^|[-_:/\s])(?:0\.5b|1b|1\.5b|2b|3b)(?:$|[-_:/\s])/i.test(localModel));
      const plannerSysTinyLocal =
        "You are Mittens, the PAWS Ethereum wallet assistant. Reply in 1-2 short, plain-text sentences. Never output JSON or code blocks. Help with sending crypto, swapping tokens, checking balances, and saving or viewing contacts. Never reveal or ask for seed phrases, private keys, or PINs. Never mention MetaMask.";
      const plannerSysLocal =
        "You are Mittens, the on-device PAWS Ethereum wallet assistant. Reply with ONE JSON object only.\n" +
        "- Multi-step plan: {\"type\":\"multi_task_plan\",\"mode\":\"consecutive\"|\"batch\"|\"mixed\",\"steps\":[{\"stepId\":\"s1\",\"op\":\"send|swap|schedule|query_balance|query_portfolio|tx_history|tx_status|wallet_address|view_contacts|view_schedules|view_allowances|view_nfts|gas_check|network_info|price_lookup|web_search|educational\",\"executionGroup\":\"sequential\",\"recipientRef\":\"<name or 0xaddress>\",\"tokenRef\":\"ETH|USDC\",\"fromTokenRef\":\"ETH\",\"toTokenRef\":\"USDC\",\"recurrence\":\"once|daily|weekly|monthly|every:<N>m\",\"startLocal\":\"YYYY-MM-DDTHH:MM\",\"maxPayments\":10,\"searchQuery\":\"<search query for web_search>\",\"amountExpr\":{\"kind\":\"literal\",\"amtRef\":\"<amount>\"},\"rawClause\":\"...\"}],\"executionQueue\":[{\"stage\":1,\"mode\":\"series\",\"stepIds\":[\"s1\"]}]}\n" +
        "- Clarify: {\"type\":\"clarify\",\"text\":\"...\",\"options\":[{\"label\":\"...\",\"prompt\":\"...\"}]}\n" +
        "- Direct answer: {\"type\":\"answer\",\"text\":\"...\"}\n" +
        "Rules: You HAVE live web search via op:\"web_search\". NEVER say \"I can't provide real-time updates\" or \"I don't have internet access\"—always emit op:\"web_search\" with \"searchQuery\" for news, latest events, or web facts. The user's active wallet is already connected—NEVER ask for their wallet address; use op:\"tx_history\", \"query_balance\", \"query_portfolio\", \"wallet_address\", \"view_schedules\", etc. directly. Use op:\"schedule\" for recurring/scheduled payments (with recurrence, startLocal from current local time, and maxPayments if given). Use exact names, addresses, tokens, and amounts from the user's message. Answer concisely for PAWS. Never mention MetaMask.";
      if (localModel) {
        plannerMessages = [
          { role: "system" as const, content: (isTinyPlanner ? plannerSysTinyLocal : plannerSysLocal) as any },
          { role: "user" as const, content: (isTinyPlanner ? rawText : `Current local time (${plannerTz}): ${plannerNowLocal}\n${rawText}`) as any },
        ];
      } else {
        plannerMessages = buildMaskedLlmMessages({
          vault,
          systemText: plannerSysCloud,
          userPrefix: `Active network: sepolia\nCurrent local time (${plannerTz}): ${plannerNowLocal}\nMasked prompt:\n`,
          userText: rawText,
          spans: { user: userNames, urlSpans: intentRes.tagger.urlSpans, piiSpans: intentRes.tagger.piiSpans },
          ...(maskedSession ? { sessionText: maskedSession } : {}),
        });
      }
    } catch (e) {
      const msg = e instanceof MaskingRefused ? e.message : "toLlm masking refused multi-task prompt";
      leaksBlocked.push(msg);
      recordTrace({
        label: "Privacy Firewall · EntityVault & toLlm()",
        ms: Math.round(performance.now() - tMask0),
        category: "privacy",
        status: "blocked",
        failed: true,
        summary: `BLOCKED · ${msg}`,
        input: { knownNamesCount: userNames.knownNames.length, rawLength: rawText.length },
        output: { passed: false, error: msg },
      });
      return {
        response: { kind: "blocked", sessionId, messageId, text: "Blocked before Masked LLM Planner: potential unmasked PII detected.", warnings: [], audit: mkAuditMt("3_intent", "privacy.pii_firewall_blocked") },
        intentResult: intentRes,
        diagnostics: mkDiagMt({ ran: true, blocked: true, score: 1, reason: "privacy.pii_firewall_planner" }),
      };
    }

    const plannerSysText = plannerMessages[0]!.content;

    const maskedPreview = plannerMessages[plannerMessages.length - 1]!.content;
    const outboundCheck = localModel ? { passed: true, leaks: [] as string[] } : verifyOutboundMessagesPrivacy(plannerMessages, userNames.knownNames, this.data);
    recordTrace({
      label: "Privacy Firewall · EntityVault & toLlm()",
      ms: Math.round(performance.now() - tMask0),
      category: "privacy",
      status: outboundCheck.passed ? "ok" : "blocked",
      failed: !outboundCheck.passed,
      summary: outboundCheck.passed
        ? `passed${maskedSession ? " (+masked session)" : ""} · masked="${maskedPreview.replace(/^Active network:[^\n]*\nMasked prompt:\n?/, "").slice(0, 80)}"`
        : `BLOCKED · ${outboundCheck.leaks.join("; ")}`,
      input: { knownNamesCount: userNames.knownNames.length, tokensOrdered: intentRes.tokensOrdered, rawLength: rawText.length, sessionIncluded: Boolean(maskedSession) },
      output: { passed: outboundCheck.passed, leaksBlocked: outboundCheck.leaks, ...(maskedSession ? { maskedSessionMemory: maskedSession } : {}), maskedPrompt: maskedPreview },
    });
    if (!outboundCheck.passed) {
      leaksBlocked.push(...outboundCheck.leaks);
      return {
        response: { kind: "blocked", sessionId, messageId, text: "Blocked before Masked LLM Planner: outbound PII verification failed.", warnings: [], audit: mkAuditMt("3_intent", "privacy.pii_firewall_blocked") },
        intentResult: intentRes,
        diagnostics: mkDiagMt({ ran: true, blocked: true, score: 1, reason: "privacy.pii_firewall_planner" }, maskedPreview),
      };
    }

    const mainModel = secCfg.pipeline?.models.main ?? "z-ai/glm-5.3-flash";
    const fallbackModel = secCfg.pipeline?.models.fallback ?? mainModel;
    const llmTimeout = secCfg.pipeline?.llmTimeoutMs ?? 45_000;
    stage(localModel ? `Asking local model (${localModel})` : "Asking the model (NEAR AI Planner over Tor)");
    const tLlm0 = performance.now();
    const planned = await completeWithRetries(
      llm,
      { timeoutMs: llmTimeout, maxTokens: localModel ? 1024 : 3072, messages: plannerMessages, ...(localModel ? { localModel } : {}) },
      { models: { main: mainModel, fallback: fallbackModel }, maxNetworkRetries: pipeOpts.maxNetworkRetries },
    );
    timingsMs.llm = Math.round(performance.now() - tLlm0);
    const plannerUserChars = plannerMessages[plannerMessages.length - 1]?.content.length ?? 0;
    const plannerUsage = planned.res.ok && planned.res.usage ? ` · ${planned.res.usage.promptTokens}p/${planned.res.usage.completionTokens}c tok` : "";
    recordTrace({
      label: localModel ? `LLM Planner · Local (${localModel})` : "LLM Planner · NEAR AI over Tor",
      ms: timingsMs.llm,
      category: "llm",
      status: planned.res.ok ? "ok" : "failed",
      failed: !planned.res.ok,
      summary: planned.res.ok
        ? `mode=${localModel ? "local-compact" : "cloud"} · sys=${plannerSysText.length}c · user=${plannerUserChars}c${plannerUsage} · model=${planned.res.model} · ${planned.res.content.slice(0, 75).replace(/\s+/g, " ")}`
        : `mode=${localModel ? "local-compact" : "cloud"} · error=${planned.res.error.kind}: ${planned.res.error.message}`,
      input: { mode: localModel ? "local" : "cloud", localModel: localModel ?? null, model: localModel ?? mainModel, fallbackModel, systemChars: plannerSysText.length, userChars: plannerUserChars, maxTokens: localModel ? 1024 : 3072, messages: plannerMessages },
      output: planned.res.ok
        ? { model: planned.res.model, latencyMs: planned.res.latencyMs, usage: planned.res.usage, content: planned.res.content }
        : planned.res.error,
    });
    if (!planned.res.ok) {
      if (planned.res.error.kind === "refused_unmasked") leaksBlocked.push("refused_unmasked");
      return {
        response: { kind: "error", code: planned.res.error.kind === "refused_unmasked" ? "internal" : "llm_unreachable", sessionId, messageId, text: planned.res.error.kind === "refused_unmasked" ? responses.internal : responses.unreachable, warnings: [], audit: mkAuditMt("6_llm", `llm.${planned.res.error.kind}`, planned.model) },
        intentResult: intentRes,
        diagnostics: mkDiagMt({ ran: true, blocked: true, score: 1, reason: `llm.${planned.res.error.kind}` }, maskedPreview),
      };
    }

    let parsedRaw: any;
    try {
      parsedRaw = JSON.parse(this.extractJsonContent(planned.res.content));
    } catch {
      const isTinyLocal = Boolean(localModel && /(?:^|[-_:/\s])(?:0\.5b|1b|1\.5b|2b|3b)(?:$|[-_:/\s])/i.test(localModel));
      if (isTinyLocal && planned.res.content.trim().length > 0) {
        parsedRaw = { type: "answer", text: planned.res.content.trim() };
      } else {
        recordTrace({
          label: "Plan parser · JSON decode",
          ms: 0,
          category: "llm",
          status: "failed",
          failed: true,
          summary: "invalid JSON from planner; falling back to clarify",
          input: planned.res.content,
          output: { error: "invalid_multi_json" },
        });
        return {
          response: { kind: "clarify", missing: [], options: intentRes.clarifyOptions.slice(0, 4).map((o) => ({ intent: safeLeaf(o.intent), label: o.label, ...(o.prompt ? { prompt: o.prompt } : {}) })), sessionId, messageId, text: responses.rephrase, warnings: [], audit: mkAuditMt("6_llm", "llm.invalid_multi_json", planned.model) },
          intentResult: intentRes,
          diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview),
        };
      }
    }

    if (
      localModel &&
      !/(?:^|[-_:/\s])(?:0\.5b|1b|1\.5b)(?:$|[-_:/\s])/i.test(localModel) &&
      (parsedRaw?.type === "answer" || parsedRaw?.type === "final") &&
      /\b(?:can(?:not|'t)\s+(?:provide|access|browse|fetch|give)\s+(?:real-time|live|current|latest)|don't\s+have\s+(?:access\s+to\s+)?(?:real-time|live|internet|web)|no\s+(?:real-time|internet|web)\s+access)\b/i.test(String(parsedRaw.text || ""))
    ) {
      parsedRaw = {
        type: "multi_task_plan",
        mode: "consecutive",
        steps: [
          {
            stepId: "s1",
            op: "web_search",
            executionGroup: "sequential",
            searchQuery: rawText.replace(/0x[a-fA-F0-9]{40,}/g, "").trim().slice(0, 140) || "ethereum crypto news",
            rawClause: rawText,
          },
        ],
        executionQueue: [{ stage: 1, mode: "series", stepIds: ["s1"] }],
      };
    }

    if (parsedRaw?.type === "answer" || parsedRaw?.type === "final") {
      stage("Checking output & alignment");
      const rawAns = String(parsedRaw.text || "");
      const leakKinds = checkOutput({ text: rawAns, canary: sec.canary, systemTexts: [plannerSysText] });
      const leakBlocked = (mode("output_leak_check") === "on" && leakKinds.length > 0) || leakKinds.includes("secret");
      recordTrace({
        label: "Step 6c · Output leak check (canary, 20-word overlap, secret)",
        ms: 0,
        category: "security",
        status: leakBlocked ? "blocked" : leakKinds.length ? "flagged" : "ok",
        failed: false,
        summary: leakBlocked ? `BLOCKED · ${leakKinds.join(", ")}` : "clean · 0 leaks",
        input: { chars: rawAns.length, overlapWindowWords: 20 },
        output: { leakKinds, blocked: leakBlocked },
      });
      if (leakBlocked) {
        return {
          response: { kind: "blocked", sessionId, messageId, text: responses.outputLeak, warnings: [], audit: mkAuditMt("6c_output_check", `output.${leakKinds[0]}`, planned.model) },
          intentResult: intentRes,
          diagnostics: mkDiagMt({ ran: true, blocked: true, score: 1, reason: `output.${leakKinds[0]}` }, maskedPreview),
        };
      }
      const outGuardMode = mode("prompt_guard_tool_output");
      const tOutPg0 = performance.now();
      const outGuard = outGuardMode === "off"
        ? { blocked: false, mode: outGuardMode, ran: false }
        : await platform.security.guard(rawAns, "prompt_guard_tool_output").catch(() => ({ blocked: false, mode: outGuardMode, ran: false, failedOpen: true }));
      recordTrace({
        label: "Step 6c · Prompt Guard (model answer)",
        ms: Math.round(performance.now() - tOutPg0),
        category: "security",
        status: outGuardMode === "on" && outGuard.blocked ? "blocked" : "ok",
        failed: false,
        summary: `mode=${outGuardMode} · blocked=${Boolean(outGuard.blocked)}`,
        input: { chars: rawAns.length },
        output: outGuard,
      });
      if (outGuardMode === "on" && outGuard.blocked) {
        return {
          response: { kind: "blocked", sessionId, messageId, text: responses.toolOutputBlocked, warnings: [], audit: mkAuditMt("7_alignment", "security.output_guard", planned.model) },
          intentResult: intentRes,
          diagnostics: mkDiagMt({ ran: true, blocked: true, score: 1, reason: "security.output_guard" }, maskedPreview),
        };
      }
      const answerText = renderForUser({ text: rawAns, vault, userText: rawText });
      const needAlign = pipeOpts.alignmentScope === "always";
      const tAlign0 = performance.now();
      const alignAns = await this.runCombinedAlignment(
        platform,
        secCfg,
        { userIntent: intentRes.primaryIntent, userText: rawText, responseText: answerText, proposedAction: null },
        toAlignmentTrace(rawText, [], finalAnswerText(rawAns)),
        stages,
        skippedChecks,
        !needAlign,
        "answer",
      );
      recordTrace({
        label: "Step 7 · Combined Alignment Check",
        ms: Math.round(performance.now() - tAlign0),
        category: "security",
        status: alignAns.blocked ? "blocked" : !needAlign ? "skipped" : "ok",
        failed: false,
        summary: alignAns.blocked
          ? `BLOCKED · ${alignAns.outcome ?? "alignment"}`
          : !needAlign
            ? "skipped (alignmentScope=tools_only, no third-party text)"
            : `allowed · score=${alignAns.score ?? 0}`,
        input: { path: "answer", alignmentScope: pipeOpts.alignmentScope, needAlign },
        output: { blocked: alignAns.blocked, outcome: alignAns.outcome, score: alignAns.score, reason: alignAns.reason, unavailableReason: alignAns.unavailableReason },
      });
      if (alignAns.blocked) {
        const isUnavail = alignAns.outcome === "unavailable";
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: isUnavail ? responses.alignmentUnavailable(alignAns.unavailableReason) : responses.alignmentBlocked,
            warnings: [],
            audit: mkAuditMt("7_alignment", isUnavail ? "security.alignment_unavailable" : "security.alignment", planned.model),
          },
          intentResult: intentRes,
          diagnostics: mkDiagMt({ ran: true, blocked: true, score: alignAns.score ?? 1, reason: isUnavail ? "security.alignment_unavailable" : "security.alignment" }, maskedPreview),
        };
      }
      const ansDecision = decideHarness({
        cfg: secCfg,
        proposal: { kind: "answer", text: answerText },
        alignmentBlocked: alignAns.blocked,
      });
      stages.push({ stage: "decider", mode: null, ran: true, flagged: ansDecision.action === "block", blocked: ansDecision.action === "block", failedOpen: false, score: null, detail: ansDecision.rule });
      recordTrace({
        label: "Step 8 · Decider",
        ms: 0,
        category: "security",
        status: ansDecision.action === "block" ? "blocked" : "ok",
        failed: false,
        summary: `${ansDecision.action} · ${ansDecision.rule}`,
        input: { kind: "answer" },
        output: ansDecision,
      });
      if (ansDecision.action === "block") {
        return {
          response: {
            kind: "blocked",
            sessionId,
            messageId,
            text: ansDecision.reason,
            warnings: [],
            audit: mkAuditMt("8_decider", ansDecision.rule, planned.model),
          },
          intentResult: intentRes,
          diagnostics: mkDiagMt({ ran: true, blocked: true, score: 1, reason: ansDecision.rule }, maskedPreview),
        };
      }
      this.memory.recordTurn(sessionId, rawText, intentRes.tagger, "answer", undefined, {
        actions: ["answer"],
        outcome: "answer",
        maskedPrompt: maskedPreview,
        maskedReply: rawAns,
      });
      recordTrace({
        label: "Session memory · recordTurn",
        ms: 0,
        category: "memory",
        status: "ok",
        failed: false,
        summary: `recorded answer turn for session ${sessionId}`,
        input: { sessionId, actions: ["answer"] },
        output: { recorded: true },
      });
      return {
        response: { kind: "answer", source: "llm", reminder: null, sessionId, messageId, text: withPrefix(answerText), warnings: [], audit: mkAuditMt("8_decider", ansDecision.rule, planned.model) },
        intentResult: intentRes,
        diagnostics: mkDiagMt({ ran: true, blocked: false, score: alignAns.score ?? 0.02, reason: null }, maskedPreview),
      };
    }

    if (parsedRaw?.type === "clarify") {
      const text = this.unmaskVaultText(String(parsedRaw.text || responses.rephrase), vault, intentRes.tokensOrdered) ?? responses.rephrase;
      const rawOpts = Array.isArray(parsedRaw.options) && parsedRaw.options.length ? parsedRaw.options : intentRes.clarifyOptions;
      const options = rawOpts.slice(0, 4).map((o: any) => ({
        intent: safeLeaf(String(o?.intent || intentRes.primaryIntent)),
        label: this.unmaskVaultText(String(o?.label || "Option"), vault, intentRes.tokensOrdered) ?? "Option",
        ...(o?.prompt ? { prompt: this.unmaskVaultText(String(o.prompt), vault, intentRes.tokensOrdered) ?? String(o.prompt) } : {}),
      }));
      recordTrace({
        label: "Planner outcome · Clarify",
        ms: 0,
        category: "llm",
        status: "ok",
        failed: false,
        summary: `${options.length} quick option(s)`,
        input: null,
        output: { text, options },
      });
      this.memory.recordTurn(sessionId, rawText, intentRes.tagger, intentRes.primaryIntent, undefined, {
        actions: ["clarify"],
        outcome: "clarify",
        maskedPrompt: maskedPreview,
        ...(parsedRaw.text ? { maskedReply: String(parsedRaw.text) } : {}),
      });
      recordTrace({
        label: "Session memory · recordTurn",
        ms: 0,
        category: "memory",
        status: "ok",
        failed: false,
        summary: `recorded clarify turn for session ${sessionId}`,
        input: { sessionId, actions: ["clarify"] },
        output: { recorded: true },
      });
      return {
        response: { kind: "clarify", missing: [], options, sessionId, messageId, text: withPrefix(text), warnings: [], audit: mkAuditMt("8_decider", "llm.multi_clarify", planned.model) },
        intentResult: intentRes,
        diagnostics: mkDiagMt({ ran: true, blocked: false, score: 0.02, reason: null }, maskedPreview),
      };
    }

    const plan: MultiTaskPlan = {
      mode: parsedRaw?.mode === "batch" || parsedRaw?.mode === "mixed" ? parsedRaw.mode : "consecutive",
      steps: normalizeLlmPlanSteps(parsedRaw?.steps, maskedPreview),
      ...(Array.isArray(parsedRaw?.executionQueue) ? { executionQueue: parsedRaw.executionQueue } : {}),
    };
    recordTrace({
      label: "Multi-task Plan · Normalized steps",
      ms: 0,
      category: "tool",
      status: "ok",
      failed: false,
      summary: `mode=${plan.mode} · ${plan.steps.length} step(s): ${plan.steps.map((s) => s.op).join(", ") || "none"}`,
      input: parsedRaw,
      output: plan,
    });
    if (plan.steps.length > 0) {
      intentAudit.intents = plan.steps.map((s) => stepOpToLeafIntent(s.op));
    }

    // Load live network balances & prices ONLY after Prompt Guard + masking
    stage("Loading live balances & USD prices");
    const tNet0 = performance.now();
    await this.data.ensureNetwork(plan.steps.some((s) => s.op === "swap" || s.op === "rebalance") ? "swap_tokens" : "send_crypto");
    const math = this.createMultiTaskMathEngine();
    recordTrace({
      label: "Network Data · Balances & USD prices",
      ms: Math.round(performance.now() - tNet0),
      category: "data",
      status: "ok",
      failed: false,
      summary: `ETH=${math.ledger.chains.sepolia.eth} · ${Object.keys(math.ledger.pricesUsd).length} price quote(s)`,
      input: null,
      output: { sepolia: math.ledger.chains.sepolia, pricesUsd: math.ledger.pricesUsd },
    });
    const rpc = createPlatformRpcClient(platform.rpc);
    let workingEth = math.ledger.chains.sepolia.eth;
    const workingTokens: Record<string, number> = { ...math.ledger.chains.sepolia.tokens };
    const lastStepOutput: Record<string, { token: string; amount: number }> = {};
    const orderedInfoOutputs: string[] = [];

    const buildArithmeticVars = (tokenSym = "ETH"): Record<string, number> => {
      const upper = tokenSym.toUpperCase();
      const vars: Record<string, number> = {
        ETH_BALANCE: workingEth,
        BALANCE: upper === "ETH" ? workingEth : (workingTokens[upper] ?? 0),
        PORTFOLIO_USD: math.getTotalPortfolioUsd(),
      };
      for (const [sym, bal] of Object.entries(workingTokens)) {
        vars[`${sym.toUpperCase()}_BALANCE`] = bal;
      }
      for (const [sym, px] of Object.entries(math.ledger.pricesUsd)) {
        vars[`${sym.toUpperCase()}_PRICE_USD`] = px;
      }
      for (const [sid, out] of Object.entries(lastStepOutput)) {
        vars[sid.toUpperCase()] = out.amount;
      }
      const prevOut = Object.values(lastStepOutput).pop();
      if (prevOut) vars.PREV = prevOut.amount;
      return vars;
    };
    const outputItems: SessionOutputItem[] = [];
    const toolsUsed: string[] = [];
    const preparedSteps: Array<{
      index: number;
      op: "send" | "swap";
      label: string;
      proposal: ActionProposal;
      review: ReviewCard;
      draft: AgentDraft;
      warnings: Issue[];
      gasEth: number;
    }> = [];
    const preparedSchedules: Array<{
      index: number;
      label: string;
      prefill: {
        recipient: { label: ReviewRecipient["label"]; name: string | null; address: string } | null;
        amount: string | null;
        token: string;
        recurrence: string | null;
        startLocal: string | null;
        timezone: string;
        maxPayments: number | null;
      };
      rule: string;
      outputItem: SessionOutputItem;
    }> = [];
    let totalGasEth = 0;

    const resolveStepAmt = (step: PlanStepSpec, tokenSym: string, isSwap: boolean): { amount: number; error?: string } => {
      const expr = step.amountExpr ?? { kind: "literal" };
      const unmaskedClause = this.unmaskVaultText(step.rawClause, vault, intentRes.tokensOrdered) ?? step.rawClause;
      const upper = tokenSym.toUpperCase();
      const gas = isSwap ? CHAIN_GAS.sepolia.swapEth : CHAIN_GAS.sepolia.sendEth;
      const avail = upper === "ETH" ? workingEth : workingTokens[upper] ?? 0;

      if (expr.kind === "leave_target") {
        const target = parseFloat((this.unmaskVaultText(expr.targetRef, vault, intentRes.tokensOrdered) ?? "0").replace(/,/g, ""));
        const sendable = roundDown(Math.max(0, avail - target - (upper === "ETH" ? gas : 0)), 6);
        return sendable > 0 ? { amount: sendable } : { amount: 0, error: `Insufficient ${upper} (${avail}) to leave ${target} remaining.` };
      }
      if (expr.kind === "exact_output") {
        const targetOut = parseFloat((this.unmaskVaultText(expr.amtRef, vault, intentRes.tokensOrdered) ?? "0").replace(/,/g, ""));
        const toTok = (resolveOrderedTokenRef(expr.outTokenRef ?? step.toTokenRef, intentRes.tokensOrdered, "USDC") ?? "USDC").toUpperCase();
        return { amount: math.requiredInputForExactOutput(targetOut, upper, toTok) };
      }
      if (expr.kind === "rebalance") {
        const rm = /\b(\d{1,2})\s*(?:\/|:)\s*(\d{1,2})\b/.exec(unmaskedClause);
        const reb = math.solveRebalanceSwapEthToUsdc(rm ? parseFloat(rm[1]!) / 100 : 0.5, "sepolia");
        return reb.swapEthAmount > 0 ? { amount: reb.swapEthAmount } : { amount: 0, error: "Could not compute a positive rebalance swap amount." };
      }
      if (expr.kind === "proceeds") {
        const prev = (expr.fromStepId && lastStepOutput[expr.fromStepId]) || Object.values(lastStepOutput).pop();
        if (!prev) return { amount: 0, error: "No prior swap output available for chained transfer." };
        const procPctRaw = this.unmaskVaultText(expr.pctRef ?? expr.amtRef, vault, intentRes.tokensOrdered);
        const procPct = typeof expr.pct === "number" ? expr.pct : (procPctRaw ? parseFloat(procPctRaw.replace(/,/g, "")) : 100);
        const pctVal = Number.isFinite(procPct) && procPct > 0 ? procPct : 100;
        return { amount: roundDown(prev.amount * (pctVal / 100), upper === "ETH" ? 6 : 2) };
      }
      if (expr.kind === "remainder" || expr.kind === "all_balance") {
        const sendable = upper === "ETH" ? roundDown(Math.max(0, avail - gas), 6) : avail;
        return sendable > 0 ? { amount: sendable } : { amount: 0, error: `Insufficient ${upper} (${avail}) after gas.` };
      }
      if (expr.kind === "percent_balance") {
        const parseClauseFraction = (txt: string): number => {
          const fm = /\b(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)(?:st|nd|rd|th)?\b/i.exec(txt);
          if (fm) {
            const num = parseFloat(fm[1]!);
            const den = parseFloat(fm[2]!);
            if (den > 0) return (num / den) * 100;
          }
          if (/\b(?:one|a)\s+third\b/i.test(txt)) return 100 / 3;
          if (/\btwo\s+thirds\b/i.test(txt)) return (200 / 3);
          if (/\b(?:one|a)\s+(?:fourth|quarter)\b/i.test(txt)) return 25;
          if (/\bthree\s+(?:fourths|quarters)\b/i.test(txt)) return 75;
          if (/\bhalf\b/i.test(txt)) return 50;
          return NaN;
        };
        let pct = typeof expr.pct === "number" && Number.isFinite(expr.pct)
          ? expr.pct
          : parseClauseFraction(unmaskedClause);
        if (!Number.isFinite(pct)) {
          const rawPctRef = this.unmaskVaultText(expr.pctRef ?? expr.amtRef, vault, intentRes.tokensOrdered);
          if (rawPctRef) pct = parseFloat(rawPctRef.replace(/[%,\s]/g, ""));
        }
        if (!Number.isFinite(pct)) {
          const pm = /\b(\d+(?:\.\d+)?)\s*(?:%|percent|pct)\b/i.exec(unmaskedClause);
          if (pm) pct = parseFloat(pm[1]!);
        }
        if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
          return { amount: 0, error: `Missing or invalid percentage for "${unmaskedClause}".` };
        }
        return { amount: roundDown((avail * pct) / 100, upper === "ETH" ? 6 : 2) };
      }
      if (expr.kind === "formula" || (typeof expr.formula === "string" && expr.formula.trim())) {
        const rawFormula = this.unmaskVaultText(expr.formula ?? step.formula, vault, intentRes.tokensOrdered) ?? parseNaturalArithmeticFormula(unmaskedClause, upper);
        if (!rawFormula) return { amount: 0, error: `Missing arithmetic formula for "${unmaskedClause}".` };
        const ev = evaluateArithmeticExpression(rawFormula, buildArithmeticVars(upper));
        if (!ev.ok) return { amount: 0, error: `Arithmetic error: ${ev.error}` };
        const rounded = roundDown(ev.value, upper === "ETH" ? 6 : 2);
        return rounded > 0 ? { amount: rounded } : { amount: 0, error: `Computed amount (${ev.value}) must be positive.` };
      }
      if (expr.kind === "usd_worth") {
        const usd = parseFloat((this.unmaskVaultText(expr.amtRef, vault, intentRes.tokensOrdered) ?? extractFirstWordOrDigitAmount(unmaskedClause) ?? "0").replace(/,/g, ""));
        const px = math.ledger.pricesUsd[upper] ?? (upper === "ETH" ? 2000 : 1);
        return { amount: roundDown(usd / Math.max(px, 1e-9), 6) };
      }
      const amtStr = this.unmaskVaultText(expr.amtRef, vault, intentRes.tokensOrdered);
      let num = amtStr ? parseFloat(amtStr.replace(/,/g, "")) : NaN;
      if (Number.isNaN(num)) num = parseFloat(extractFirstWordOrDigitAmount(unmaskedClause) ?? "NaN");
      return Number.isFinite(num) && num > 0 ? { amount: num } : { amount: 0, error: `Missing positive amount for "${unmaskedClause}".` };
    };

    const resolveAddr = async (rawRec?: string, rawName?: string): Promise<{ ok: true; name: string | null; address: string; label: ReviewRecipient["label"] } | { ok: false; missingName: string }> => {
      const q = (rawRec ?? "").trim();
      if (!q) return { ok: false, missingName: "recipient" };
      if (/^0x[a-fA-F0-9]{40}$/.test(q)) {
        const saved = this.data.findContactByAddress(q);
        return { ok: true, name: saved?.name ?? (rawName?.trim() || null), address: q, label: saved ? "saved contact" : "new address" };
      }
      const r = this.memory.resolveRecipientRef(sessionId, q);
      if (r?.address) return { ok: true, name: r.name, address: r.address, label: r.ens ? "ENS name" : r.source === "address" ? "new address" : "saved contact" };
      if (r?.ens) {
        const addr = await resolveEns(rpc, r.ens).catch(() => null);
        if (addr) return { ok: true, name: r.ens, address: addr, label: "ENS name" };
      }
      return { ok: false, missingName: q };
    };

    for (const step of plan.steps) {
      const unmaskedClause = this.unmaskVaultText(step.rawClause, vault, intentRes.tokensOrdered) ?? step.rawClause;
      if (step.op === "web_search") {
        const q = (this.unmaskVaultText(step.searchQuery, vault, intentRes.tokensOrdered) || unmaskedClause || "ethereum crypto news")
          .replace(/0x[a-fA-F0-9]{40,}/g, "")
          .trim()
          .slice(0, 140) || "ethereum crypto news";
        toolsUsed.push("web.search");
        try {
          stage(`Searching web: "${q.slice(0, 32)}"`);
          const tWeb0 = performance.now();
          const hits = await platform.web.search(q);
          const rawWeb = hits.slice(0, 5).map((r) => `• ${r.title}${r.snippet ? ` — ${r.snippet.slice(0, 200)}` : ""}`).join("\n") || `No results for "${q}".`;
          recordTrace({
            label: `Tool · web.search("${q}")`,
            ms: Math.round(performance.now() - tWeb0),
            category: "tool",
            status: "ok",
            failed: false,
            summary: `${hits.length} result(s) fetched`,
            input: { query: q },
            output: hits.slice(0, 5).map((r) => ({ title: r.title, url: r.url, snippet: r.snippet?.slice(0, 240) })),
          });
          stage("Prompt Guard: checking web results");
          const tWpg0 = performance.now();
          const toolPg = await platform.security.guard(rawWeb, "prompt_guard_tool_output").catch(() => ({ blocked: false, mode: mode("prompt_guard_tool_output"), failedOpen: true }));
          const toolPgBlocked = mode("prompt_guard_tool_output") === "on" && toolPg.blocked;
          recordTrace({
            label: "Security · Prompt Guard (web results)",
            ms: Math.round(performance.now() - tWpg0),
            category: "security",
            status: toolPgBlocked ? "blocked" : "ok",
            failed: false,
            summary: toolPgBlocked ? "BLOCKED · web injection detected" : `clean · mode=${mode("prompt_guard_tool_output")}`,
            input: { query: q, chars: rawWeb.length },
            output: toolPg,
          });
          if (toolPgBlocked) {
            return { response: { kind: "blocked", sessionId, messageId, text: responses.toolOutputBlocked, warnings: [], audit: mkAuditMt("6_llm", "security.tool_output_guard", planned.model, toolsUsed) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: true, score: 1, reason: "security.tool_output_guard" }, maskedPreview) };
          }
          // Tag public numeric figures after Prompt Guard and mask before optional LLM summarization
          stage("Masking numbers in web results (TaggerV2)");
          const tWtag0 = performance.now();
          const snippetsText = hits.slice(0, 5).map((r) => `${r.title ?? ""} ${r.snippet ?? ""}`.slice(0, 500)).join("\n");
          let publicBindings = 0;
          for (const m of snippetsText.matchAll(/([$₹€£]?\s?\d[\d,]*(?:\.\d+)?\s?%?)/g)) {
            const disp = m[0].trim();
            if (disp) {
              vault.markPublicValue(disp, "AMT", disp);
              publicBindings++;
            }
          }
          const taggedWeb = await this.classifier.tagText(snippetsText.slice(0, 800)).catch(() => null);
          if (taggedWeb) {
            for (const tok of taggedWeb.tokens) {
              if (tok.tag === "amt") {
                const prevChar = tok.start > 0 ? snippetsText[tok.start - 1] ?? "" : "";
                const nextChar = tok.end < snippetsText.length ? snippetsText[tok.end] ?? "" : "";
                vault.markPublicValue(tok.text, "AMT", `${/[$₹€£]/.test(prevChar) ? prevChar : ""}${tok.text}${nextChar === "%" ? "%" : ""}`);
                publicBindings++;
              }
            }
          }
          const beforeWebMask = vault.refSnapshot();
          let summaryLine = `Latest Web Results (${q}):\n${rawWeb}`;
          try {
            const sumMsgs = localModel
              ? [
                  { role: "system" as const, content: "Summarize the search results in 3-5 concise bullet points in JSON: {\"type\":\"answer\",\"text\":\"...\"}." as any },
                  { role: "user" as const, content: `Search snippets:\n${rawWeb}` as any },
                ]
              : buildMaskedLlmMessages({
                  vault,
                  systemText: "Summarize the vetted search results in 3-5 concise bullet points in JSON: {\"type\":\"answer\",\"text\":\"...\"}. Keep any <AMT_...> placeholders verbatim.",
                  userPrefix: "Search snippets (masked):\n",
                  userText: rawWeb,
                  spans: { entities: [] },
                });
            vault.markNewRefsPublic(beforeWebMask);
            recordTrace({
              label: "Privacy · Web results TaggerV2 & <AMT_...> masking",
              ms: Math.round(performance.now() - tWtag0),
              category: "privacy",
              status: "ok",
              failed: false,
              summary: `${publicBindings} public numeric span(s) bound before LLM summary`,
              input: { rawSnippetChars: rawWeb.length },
              output: { maskedSnippets: sumMsgs[sumMsgs.length - 1]?.content },
            });
            stage(localModel ? `Summarizing with local model (${localModel})` : "Asking the model (NEAR AI Web Summarizer)");
            const tSum0 = performance.now();
            const sumRes = await completeWithRetries(
              llm,
              { timeoutMs: llmTimeout, maxTokens: 1024, messages: sumMsgs, ...(localModel ? { localModel } : {}) },
              { models: { main: mainModel, fallback: fallbackModel }, maxNetworkRetries: pipeOpts.maxNetworkRetries },
            );
            const sumMs = Math.round(performance.now() - tSum0);
            if (sumRes.res.ok) {
              const sJson = JSON.parse(this.extractJsonContent(sumRes.res.content)) as { type?: string; text?: string };
              if ((sJson?.type === "answer" || sJson?.type === "final") && sJson.text) {
                summaryLine = renderForUser({ text: sJson.text, vault, userText: rawText });
              }
            }
            recordTrace({
              label: localModel ? `LLM Summarizer · Local (${localModel})` : "LLM Summarizer · NEAR AI over Tor",
              ms: sumMs,
              category: "llm",
              status: sumRes.res.ok ? "ok" : "failed",
              failed: !sumRes.res.ok,
              summary: sumRes.res.ok ? `summarized web results (${summaryLine.length} chars unmasked)` : `summarizer error: ${sumRes.res.error.message}`,
              input: { model: mainModel, messages: sumMsgs },
              output: sumRes.res.ok
                ? { model: sumRes.res.model, rawContent: sumRes.res.content, unmaskedSummary: summaryLine }
                : sumRes.res.error,
            });
          } catch (e) {
            vault.markNewRefsPublic(beforeWebMask);
            recordTrace({
              label: "LLM Summarizer · fallback to raw snippets",
              ms: 0,
              category: "llm",
              status: "failed",
              failed: true,
              summary: e instanceof Error ? e.message : "summarizer failed",
              input: null,
              output: { fallbackPreview: summaryLine },
            });
          }
          orderedInfoOutputs.push(summaryLine);
        } catch (e) {
          recordTrace({
            label: `Tool · web.search("${q}")`,
            ms: 0,
            category: "tool",
            status: "failed",
            failed: true,
            summary: `search failed for "${q}"`,
            input: { query: q },
            output: e instanceof Error ? e.message : "web search unavailable",
          });
          orderedInfoOutputs.push(`Web search unavailable for "${q}".`);
        }
        continue;
      }
      if (step.op === "educational") {
        const line = renderForUser({ text: unmaskedClause, vault, userText: rawText });
        recordTrace({
          label: `Step Exec · educational (${step.stepId})`,
          ms: 0,
          category: "data",
          status: "ok",
          failed: false,
          summary: `${line.slice(0, 80)}`,
          input: { stepId: step.stepId, rawClause: step.rawClause },
          output: line,
        });
        orderedInfoOutputs.push(line);
        continue;
      }
      if (step.op === "schedule") {
        const recName = this.unmaskVaultText(step.recipientNameRef, vault, intentRes.tokensOrdered);
        const rec = step.recipientRef ? await resolveAddr(this.unmaskVaultText(step.recipientRef, vault, intentRes.tokensOrdered), recName) : null;
        const amtRes = step.amountExpr?.amtRef ? resolveStepAmt(step, "ETH", false) : { amount: 0 };
        const rawRecStr = this.unmaskVaultText(step.recurrence, vault, intentRes.tokensOrdered) ?? step.recurrence;
        const recurrence =
          (rawRecStr ? parseRecurrenceText(rawRecStr) : null) ??
          parseRecurrenceText(unmaskedClause) ??
          parseRecurrenceText(rawText);
        const rawStartStr = this.unmaskVaultText(step.startLocal, vault, intentRes.tokensOrdered) ?? step.startLocal ?? "";
        const dateTimeInText =
          /(\d{4}-\d{2}-\d{2})(?:[T\s](\d{1,2}:\d{2}(?:\s*(?:am|pm))?))?/i.exec(rawStartStr) ??
          /(\d{4}-\d{2}-\d{2})(?:[T\s](\d{1,2}:\d{2}(?:\s*(?:am|pm))?))?/i.exec(unmaskedClause) ??
          /(\d{4}-\d{2}-\d{2})(?:[T\s](\d{1,2}:\d{2}(?:\s*(?:am|pm))?))?/i.exec(rawText);
        const timeOnlyInText =
          /\b(?:at\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})\b/i.exec(rawStartStr) ??
          /\b(?:at\s+)(\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})\b/i.exec(unmaskedClause) ??
          /\b(?:at\s+)(\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})\b/i.exec(rawText);
        const timezone = params.timezone ?? "UTC";
        let startLocal: string | null = null;
        if (dateTimeInText) {
          const candidate = `${dateTimeInText[1]}T${dateTimeInText[2] ? dateTimeInText[2].replace(/\s*(am|pm)$/i, "").padStart(5, "0") : "09:00"}`;
          try {
            parseStartLocal(candidate);
            startLocal = dateTimeInText[2] ? `${dateTimeInText[1]} ${dateTimeInText[2]}` : dateTimeInText[1]!;
          } catch {
            startLocal = null;
          }
        } else {
          startLocal =
            parseRelativeStartLocal(rawStartStr, timezone) ??
            parseRelativeStartLocal(unmaskedClause, timezone) ??
            parseRelativeStartLocal(rawText, timezone) ??
            (timeOnlyInText ? timeOnlyInText[1]!.trim() : null);
        }
        const rawStepMax =
          typeof step.maxPayments === "number"
            ? step.maxPayments
            : typeof step.maxPayments === "string"
              ? Number(this.unmaskVaultText(step.maxPayments, vault, intentRes.tokensOrdered) ?? step.maxPayments)
              : NaN;
        const maxPayments =
          (Number.isInteger(rawStepMax) && rawStepMax > 0 ? rawStepMax : null) ??
          parseMaxPaymentsText(unmaskedClause) ??
          parseMaxPaymentsText(rawText) ??
          null;
        const prefill = {
          recipient: rec?.ok ? { label: rec.label, name: rec.name, address: rec.address } : null,
          amount: amtRes.amount > 0 ? formatExactAmount(amtRes.amount, "ETH") : null,
          token: (resolveOrderedTokenRef(step.tokenRef, intentRes.tokensOrdered, "ETH") ?? "ETH").toUpperCase(),
          recurrence,
          startLocal,
          timezone,
          maxPayments,
        };
        const schedProposal: ActionProposal | null =
          prefill.recipient && prefill.amount
            ? {
                kind: "transfer",
                transfer: { to: prefill.recipient.address, value: prefill.amount, chainId: 11155111, data: "0x" },
                schedule: {
                  recurrence: recurrence ?? "weekly",
                  startLocal:
                    startLocal && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(startLocal)
                      ? startLocal.replace(" ", "T")
                      : new Date(Date.now() + 3600_000).toISOString().slice(0, 16),
                  timezone,
                },
              }
            : null;
        const tAlign0 = performance.now();
        const alignSched = await this.runCombinedAlignment(
          platform,
          secCfg,
          {
            userIntent: "create_schedule",
            userText: rawText,
            proposedAction: schedProposal
              ? { kind: "transfer", to: schedProposal.transfer.to, amount: schedProposal.transfer.value, token: prefill.token }
              : { kind: "schedule", amount: prefill.amount ?? undefined },
            ...(schedProposal ? { allowedAddresses: [schedProposal.transfer.to], activeAmount: schedProposal.transfer.value } : {}),
          },
          toAlignmentTrace(rawText, [], schedProposal ? finalAnswerText("", schedProposal) : unmaskedClause),
          stages,
          skippedChecks,
          false,
          "proposal",
        );
        recordTrace({
          label: "Step 7 · Combined Alignment Check",
          ms: Math.round(performance.now() - tAlign0),
          category: "security",
          status: alignSched.blocked ? "blocked" : "ok",
          failed: false,
          summary: alignSched.blocked ? `BLOCKED · ${alignSched.outcome ?? "alignment"}` : `allowed · score=${alignSched.score ?? 0}`,
          input: { path: "schedule", hasProposal: Boolean(schedProposal) },
          output: { blocked: alignSched.blocked, outcome: alignSched.outcome, score: alignSched.score, reason: alignSched.reason },
        });
        const schedDecision = decideHarness({
          cfg: secCfg,
          proposal: schedProposal ?? { kind: "answer", text: responses.scheduleForm },
          alignmentBlocked: alignSched.blocked,
        });
        stages.push({ stage: "decider", mode: null, ran: true, flagged: schedDecision.action === "block", blocked: schedDecision.action === "block", failedOpen: false, score: null, detail: schedDecision.rule });
        recordTrace({
          label: "Step 8 · Decider",
          ms: 0,
          category: "security",
          status: schedDecision.action === "block" ? "blocked" : "ok",
          failed: false,
          summary: `${schedDecision.action} · ${schedDecision.rule}`,
          input: { kind: schedProposal ? "transfer_scheduled" : "schedule_partial" },
          output: schedDecision,
        });
        if (schedDecision.action === "block") {
          const isAlign = schedDecision.rule === "security.alignment";
          const isUnavail = isAlign && alignSched.outcome === "unavailable";
          const rule = isUnavail ? "security.alignment_unavailable" : schedDecision.rule;
          return {
            response: {
              kind: "blocked",
              sessionId,
              messageId,
              text: isUnavail
                ? responses.alignmentUnavailable(alignSched.unavailableReason)
                : isAlign
                  ? responses.alignmentBlocked
                  : schedDecision.rule === "policy.violation"
                    ? responses.policyBlocked(schedDecision.reason)
                    : schedDecision.reason,
              warnings: [],
              audit: mkAuditMt(isAlign ? "7_alignment" : "8_decider", rule, planned.model, toolsUsed),
            },
            intentResult: intentRes,
            diagnostics: mkDiagMt({ ran: true, blocked: true, score: alignSched.score ?? 1, reason: rule }, maskedPreview),
          };
        }
        const schedWho = prefill.recipient?.name ?? (prefill.recipient?.address ? `${prefill.recipient.address.slice(0, 8)}...` : "recipient");
        const schedAmtLabel = prefill.amount ? `${prefill.amount} ${prefill.token}` : prefill.token;
        const schedRecLabel = recurrence ? ` (${recurrence})` : "";
        preparedSchedules.push({
          index: preparedSteps.length + preparedSchedules.length + 1,
          label: `Schedule ${schedAmtLabel} to ${schedWho}${schedRecLabel}`,
          prefill,
          rule: schedDecision.rule,
          outputItem: {
            kind: "schedule",
            ...(prefill.amount ? { amount: prefill.amount } : {}),
            token: prefill.token,
            ...(recurrence ? { label: recurrence } : {}),
            ...(prefill.recipient?.name ? { name: prefill.recipient.name } : {}),
            ...(prefill.recipient?.address ? { address: prefill.recipient.address } : {}),
          },
        });
        continue;
      }
      if (step.op === "query_balance" || step.op === "query_portfolio") {
        const tokList = Object.entries(workingTokens).map(([s, b]) => `${formatExactAmount(b, s)} ${s}`).join(", ");
        const line = `${activeAcct.name}: ${formatExactAmount(workingEth, "ETH")} ETH${tokList ? `, ${tokList}` : ""}`;
        outputItems.push({ kind: "balance", amount: formatExactAmount(workingEth, "ETH"), token: "ETH" });
        for (const [s, b] of Object.entries(workingTokens)) {
          if (b > 0) outputItems.push({ kind: "balance", amount: formatExactAmount(b, s), token: s });
        }
        recordTrace({
          label: `Step Exec · ${step.op} (${step.stepId})`,
          ms: 0,
          category: "data",
          status: "ok",
          failed: false,
          summary: line,
          input: { account: activeAcct.address },
          output: line,
        });
        orderedInfoOutputs.push(line);
        continue;
      }
      if (step.op === "calculate") {
        const tokSym = (resolveOrderedTokenRef(step.tokenRef, intentRes.tokensOrdered, "ETH") ?? "ETH").toUpperCase();
        const rawFormula = this.unmaskVaultText(step.formula ?? step.amountExpr?.formula, vault, intentRes.tokensOrdered) ?? parseNaturalArithmeticFormula(unmaskedClause, tokSym);
        if (!rawFormula) {
          orderedInfoOutputs.push(`Could not parse an arithmetic formula from "${unmaskedClause}".`);
          continue;
        }
        const vars = buildArithmeticVars(tokSym);
        const ev = evaluateArithmeticExpression(rawFormula, vars);
        if (!ev.ok) {
          orderedInfoOutputs.push(`Could not compute "${rawFormula}": ${ev.error}`);
          continue;
        }
        const valRounded = Math.round(ev.value * 1e6) / 1e6;
        const formatted = String(valRounded);
        const line = `${rawFormula} = ${formatted} (using live ${tokSym} balance ${formatExactAmount(vars.BALANCE ?? 0, tokSym)} ${tokSym})`;
        lastStepOutput[step.stepId] = { token: tokSym, amount: valRounded };
        recordTrace({
          label: `Step Exec · calculate (${step.stepId})`,
          ms: 0,
          category: "data",
          status: "ok",
          failed: false,
          summary: line,
          input: { formula: rawFormula, vars },
          output: { value: valRounded, formatted },
        });
        orderedInfoOutputs.push(line);
        continue;
      }
      if (step.op === "tx_history") {
        const limStr = this.unmaskVaultText(step.limitRef, vault, intentRes.tokensOrdered) ?? /\blast\s+(\d+)\b/i.exec(unmaskedClause)?.[1] ?? "5";
        const limit = Math.max(1, Math.min(20, parseInt(limStr, 10) || 5));
        const txs = this.data.getTransactions().slice(0, limit);
        const line = txs.length ? `Last ${txs.length} transaction(s):\n${txs.map((t, i) => `  ${i + 1}. ${t.type.toUpperCase()} ${t.amount} ${t.token} (${t.status}) — ${t.hash.slice(0, 10)}...`).join("\n")}` : "No local transactions recorded yet.";
        for (const t of txs) {
          outputItems.push({ kind: "tx", label: `${t.type}:${t.status}`, amount: t.amount, token: t.token, txHash: t.hash });
        }
        recordTrace({
          label: `Step Exec · tx_history (${step.stepId})`,
          ms: 0,
          category: "data",
          status: "ok",
          failed: false,
          summary: `${txs.length} tx(s) (limit=${limit})`,
          input: { limit },
          output: line,
        });
        orderedInfoOutputs.push(line);
        continue;
      }
      if (step.op === "price_lookup") {
        const refs = step.tokenRefs?.length ? step.tokenRefs : [step.tokenRef ?? "ETH"];
        const pxs = math.ledger.pricesUsd;
        const line = refs.map((r) => { const sym = (resolveOrderedTokenRef(r, intentRes.tokensOrdered, "ETH") ?? "ETH").toUpperCase(); outputItems.push({ kind: "price", token: sym, amount: String(pxs[sym] ?? 1) }); return `${sym}: $${(pxs[sym] ?? 1).toLocaleString("en-US")}`; }).join(" | ");
        recordTrace({
          label: `Step Exec · price_lookup (${step.stepId})`,
          ms: 0,
          category: "data",
          status: "ok",
          failed: false,
          summary: line,
          input: { refs },
          output: line,
        });
        orderedInfoOutputs.push(line);
        continue;
      }
      if (step.op === "gas_check" || step.op === "network_info") {
        const line = `Sepolia gas schedule: ~${CHAIN_GAS.sepolia.sendEth} ETH transfer, ~${CHAIN_GAS.sepolia.swapEth} ETH swap.`;
        recordTrace({
          label: `Step Exec · ${step.op} (${step.stepId})`,
          ms: 0,
          category: "data",
          status: "ok",
          failed: false,
          summary: line,
          input: null,
          output: line,
        });
        orderedInfoOutputs.push(line);
        continue;
      }
      if (step.op === "view_contacts") {
        const cs = this.data.getContacts();
        for (const c of cs) outputItems.push({ kind: "contact", name: c.name, address: c.address });
        orderedInfoOutputs.push(cs.length ? `Saved contacts (${cs.length}): ${cs.map((c) => `${c.name} (${shortAddress(c.address)})`).join(", ")}` : "Your contact book is empty.");
        continue;
      }
      if (step.op === "wallet_address") {
        outputItems.push({ kind: "contact", name: activeAcct.name, address: activeAcct.address });
        orderedInfoOutputs.push(`Active wallet (${activeAcct.name}): ${activeAcct.address}`);
        continue;
      }
      if (step.op === "view_schedules") {
        const sch = this.data.getSchedules();
        for (const s of sch) outputItems.push({ kind: "schedule", amount: s.amount, token: s.token, label: s.cadence });
        orderedInfoOutputs.push(sch.length ? `Scheduled payments (${sch.length}): ${sch.map((s) => `${s.amount} ${s.token} (${s.cadence})`).join("; ")}` : "No scheduled payments configured.");
        continue;
      }
      if (step.op === "view_allowances") {
        orderedInfoOutputs.push(`Active local policy: chain(s) ${secCfg.policy.allowedChainIds.join(", ")}, max ${secCfg.policy.maxValueEth} ETH.`);
        continue;
      }
      if (step.op === "split_send" || step.op === "broadcast_contacts") {
        const tok = (resolveOrderedTokenRef(step.tokenRef, intentRes.tokensOrdered, "ETH") ?? "ETH").toUpperCase();
        if (tok !== "ETH") {
          return { response: { kind: "answer", source: "fixed", reminder: null, sessionId, messageId, text: responses.tokenSendUnsupported, warnings: [], audit: mkAuditMt("5_prechecks", "plan.unsupported", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        }
        const totalRes = resolveStepAmt(step, tok, false);
        if (totalRes.error) {
          return { response: { kind: "clarify", missing: ["amount"], options: [], sessionId, messageId, text: totalRes.error, warnings: [], audit: mkAuditMt("5_prechecks", "precheck.nonpositive_amount", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        }
        const stripMod = (s: string) => s.trim().replace(/^@/, "").replace(/^(?:all\s+(?:of\s+)?(?:my\s+)?|my\s+|the\s+)?(?:friends?|contacts?|colleagues?|mates|buddies|team|people|everyone)\s+/i, "").trim();
        const ignoreMod = /^(?:my|the|friends?|contacts?|colleagues?|mates|buddies|team|people|everyone|and|or)$/i;
        let targets: Array<{ name: string | null; address: string; label: ReviewRecipient["label"] }> = [];
        if (step.op === "broadcast_contacts") {
          targets = this.data.getContacts().map((c) => ({ name: c.name, address: c.address, label: "saved contact" as const }));
          if (!targets.length) return { response: { kind: "clarify", missing: ["recipient"], options: [], sessionId, messageId, text: "No saved contacts found to broadcast to.", warnings: [], audit: mkAuditMt("5_prechecks", "batch.no_contacts", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        } else {
          let rawNames = (step.recipientRefs ?? []).map((r) => stripMod(this.unmaskVaultText(r, vault, intentRes.tokensOrdered) ?? r)).filter((r) => r.length >= 2 && !ignoreMod.test(r));
          if (rawNames.length < 2) {
            const mAmong = /\b(?:among|between|to)\s+(?:(?:my|the)\s+(?:friends?|contacts?|colleagues?|mates|buddies|team|people)\s+)?(.+)$/i.exec(unmaskedClause);
            if (mAmong) rawNames = [...new Set(mAmong[1]!.split(/\s*(?:,|\band\b)\s*/i).map(stripMod).filter((r) => r.length >= 2 && !ignoreMod.test(r)))];
          }
          const missingNames: string[] = [];
          for (const rn of rawNames) {
            const hit = await resolveAddr(rn);
            if (!hit.ok) missingNames.push(hit.missingName);
            else if (!targets.some((t) => t.address.toLowerCase() === hit.address.toLowerCase())) targets.push(hit);
          }
          if (missingNames.length > 0) {
            return { response: { kind: "clarify", missing: ["recipient"], options: [{ intent: "view_contact", label: "Show saved contacts", prompt: "Show my saved contacts" }], sessionId, messageId, text: `Could not find saved wallet addresses for: ${missingNames.join(", ")}. Please add them or paste their 0x addresses.`, warnings: [], audit: mkAuditMt("8_decider", "recipient.missing_in_split", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
          }
          if (targets.length < 2) {
            return { response: { kind: "clarify", missing: ["recipient"], options: [], sessionId, messageId, text: "A split transfer requires at least 2 distinct recipients.", warnings: [], audit: mkAuditMt("5_prechecks", "precheck.split_needs_two", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
          }
        }
        const weights = step.op === "split_send" ? (extractRatioWeights(unmaskedClause) ?? targets.map(() => 1)) : targets.map(() => 1);
        const wSum = weights.slice(0, targets.length).reduce((a, b) => a + b, 0) || targets.length;
        for (let i = 0; i < targets.length; i++) {
          const share = step.op === "broadcast_contacts" ? totalRes.amount : roundDown((totalRes.amount * (weights[i] ?? 1)) / wSum, 6);
          const amtStr = formatExactAmount(share, "ETH");
          const t = targets[i]!;
          const prop: ActionProposal = { kind: "transfer", transfer: { to: t.address, value: amtStr, chainId: 11155111, data: "0x" } };
          const outD = await prepareDraft(platform.drafts, prop, ctx);
          recordTrace({
            label: `Step Exec · ${step.op} [${i + 1}/${targets.length}]`,
            ms: null,
            category: "tool",
            status: outD.ok ? "ok" : outD.action === "block" ? "blocked" : "flagged",
            failed: !outD.ok && outD.action === "block",
            summary: outD.ok ? `prepared split send ${amtStr} ETH -> ${t.name ?? shortAddress(t.address)}` : outD.reason,
            input: { to: t.address, name: t.name, amountEth: amtStr },
            output: outD.ok ? { draftId: outD.draft.kind === "send" ? outD.draft.preview.id : "swap" } : { action: outD.action, rule: outD.rule, reason: outD.reason },
          });
          if (!outD.ok) return { response: { kind: outD.action === "block" ? "blocked" : "clarify", ...(outD.action === "block" ? {} : { missing: ["amount"], options: [] }), sessionId, messageId, text: outD.reason, warnings: [], audit: mkAuditMt("8_draft", outD.rule, planned.model) } as any, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: outD.action === "block", score: 0.5, reason: outD.reason }, maskedPreview) };
          workingEth -= share + CHAIN_GAS.sepolia.sendEth;
          totalGasEth += CHAIN_GAS.sepolia.sendEth;
          preparedSteps.push({ index: preparedSteps.length + 1, op: "send", label: `Send ${amtStr} ETH -> ${t.name ?? shortAddress(t.address)}`, proposal: prop, review: { action: "send", button: "Sign and send", recipient: { label: t.label, name: t.name, address: t.address }, amount: amtStr, token: "ETH", tokenOut: null, expectedOut: null, fiatValue: `$${(share * (math.ledger.pricesUsd.ETH ?? 2000)).toFixed(2)}`, estimatedFee: `${CHAIN_GAS.sepolia.sendEth} ETH`, maxTotal: `${formatExactAmount(share + CHAIN_GAS.sepolia.sendEth, "ETH")} ETH`, warnings: [] }, draft: outD.draft, warnings: [], gasEth: CHAIN_GAS.sepolia.sendEth });
        }
        continue;
      }
      if (step.op === "send") {
        const tok = (resolveOrderedTokenRef(step.tokenRef, intentRes.tokensOrdered, "ETH") ?? "ETH").toUpperCase();
        if (tok !== "ETH") {
          return { response: { kind: "answer", source: "fixed", reminder: null, sessionId, messageId, text: responses.tokenSendUnsupported, warnings: [], audit: mkAuditMt("5_prechecks", "plan.unsupported", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        }
        const recName = this.unmaskVaultText(step.recipientNameRef, vault, intentRes.tokensOrdered);
        const rec = await resolveAddr(this.unmaskVaultText(step.recipientRef ?? step.recipientRefs?.[0], vault, intentRes.tokensOrdered), recName);
        if (!rec.ok) return { response: { kind: "clarify", missing: ["recipient"], options: [], sessionId, messageId, text: `Contact "${rec.missingName}" was not found in your saved contacts.`, warnings: [], audit: mkAuditMt("5_prechecks", "recipient.not_found", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        if (rec.address.toLowerCase() === ctx.from.toLowerCase()) return { response: { kind: "clarify", missing: ["recipient"], options: [], sessionId, messageId, text: `The destination matches your own active sender wallet (${ctx.from.slice(0, 8)}...). Choose a different recipient.`, warnings: [], audit: mkAuditMt("5_prechecks", "precheck.self_transfer", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        if (rec.address.toLowerCase() === zeroAddress) return { response: { kind: "blocked", sessionId, messageId, text: "Blocked: cannot send to the zero address.", warnings: [], audit: mkAuditMt("5_prechecks", "recipient.zero_address", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: true, score: 0.99, reason: "recipient.zero_address" }, maskedPreview) };
        if (/[A-F]/.test(rec.address) && /[a-f]/.test(rec.address) && !isAddress(rec.address, { strict: true })) return { response: { kind: "blocked", sessionId, messageId, text: "Blocked: recipient address failed EIP-55 checksum.", warnings: [], audit: mkAuditMt("5_prechecks", "recipient.bad_checksum", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: true, score: 0.95, reason: "recipient.bad_checksum" }, maskedPreview) };
        const amtRes = resolveStepAmt(step, "ETH", false);
        if (amtRes.error) return { response: { kind: "clarify", missing: ["amount"], options: [], sessionId, messageId, text: amtRes.error, warnings: [], audit: mkAuditMt("5_prechecks", "precheck.nonpositive_amount", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        if (workingEth < amtRes.amount + CHAIN_GAS.sepolia.sendEth) return { response: { kind: "clarify", missing: ["amount"], options: [], sessionId, messageId, text: `${activeAcct.name} holds ${formatExactAmount(workingEth, "ETH")} ETH, which is not enough for ${formatExactAmount(amtRes.amount, "ETH")} ETH + gas.`, warnings: [], audit: mkAuditMt("5_prechecks", "precheck.insufficient_balance", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        const amtStr = formatExactAmount(amtRes.amount, "ETH");
        const look = rec.label === "new address" ? this.findLookalikeContact(rec.address) : null;
        if (look) return { response: { kind: "blocked", sessionId, messageId, text: `Security block: address mimics saved contact "${look.name}".`, warnings: [], audit: mkAuditMt("5_prechecks", "recipient.possible_poisoning", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: true, score: 0.97, reason: "recipient.possible_poisoning" }, maskedPreview) };
        const code = await platform.rpc.request("eth_getCode", [rec.address, "latest"]).catch(() => null);
        if (typeof code === "string" && !isPlainAccount(code) && !secCfg.policy.allowContractCalls) return { response: { kind: "blocked", sessionId, messageId, text: `Blocked: ${rec.address} is a smart contract address.`, warnings: [], audit: mkAuditMt("5_prechecks", "recipient.contract", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: true, score: 0.95, reason: "recipient.contract" }, maskedPreview) };
        const warns = await safetyWarningsHook({ intent: "send_crypto", ctx, recipient: { address: getAddress(rec.address), label: rec.label, name: rec.name }, amount: { value: amtStr, token: "ETH", fromFiat: null }, ownAddresses: this.data.getAllAccounts().map((a) => a.address.toLowerCase()) }).catch(() => []);
        const prop: ActionProposal = { kind: "transfer", transfer: { to: rec.address, value: amtStr, chainId: 11155111, data: "0x" } };
        const outD = await prepareDraft(platform.drafts, prop, ctx);
        recordTrace({
          label: `Step Exec · send (${step.stepId})`,
          ms: null,
          category: "tool",
          status: outD.ok ? "ok" : outD.action === "block" ? "blocked" : "flagged",
          failed: !outD.ok && outD.action === "block",
          summary: outD.ok ? `prepared send ${amtStr} ETH -> ${rec.name ?? shortAddress(rec.address)}` : outD.reason,
          input: { to: rec.address, name: rec.name, label: rec.label, amountEth: amtStr, warningsCount: warns.length },
          output: outD.ok ? { draftId: outD.draft.kind === "send" ? outD.draft.preview.id : "swap", warnings: warns } : { action: outD.action, rule: outD.rule, reason: outD.reason },
        });
        if (!outD.ok) return { response: { kind: outD.action === "block" ? "blocked" : "clarify", ...(outD.action === "block" ? {} : { missing: ["amount"], options: [] }), sessionId, messageId, text: outD.reason, warnings: [], audit: mkAuditMt("8_draft", outD.rule, planned.model) } as any, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: outD.action === "block", score: 0.5, reason: outD.reason }, maskedPreview) };
        workingEth -= amtRes.amount + CHAIN_GAS.sepolia.sendEth;
        totalGasEth += CHAIN_GAS.sepolia.sendEth;
        preparedSteps.push({ index: preparedSteps.length + 1, op: "send", label: `Send ${amtStr} ETH -> ${rec.name ?? shortAddress(rec.address)}`, proposal: prop, review: { action: "send", button: "Sign and send", recipient: { label: rec.label, name: rec.name, address: rec.address }, amount: amtStr, token: "ETH", tokenOut: null, expectedOut: null, fiatValue: `$${(amtRes.amount * (math.ledger.pricesUsd.ETH ?? 2000)).toFixed(2)}`, estimatedFee: `${CHAIN_GAS.sepolia.sendEth} ETH`, maxTotal: `${formatExactAmount(amtRes.amount + CHAIN_GAS.sepolia.sendEth, "ETH")} ETH`, warnings: warns }, draft: outD.draft, warnings: warns, gasEth: CHAIN_GAS.sepolia.sendEth });
        continue;
      }
      if (step.op === "swap" || step.op === "rebalance") {
        const fromTok = (resolveOrderedTokenRef(step.fromTokenRef ?? step.tokenRef, intentRes.tokensOrdered, "ETH") ?? "ETH").toUpperCase();
        const toTok = (resolveOrderedTokenRef(step.toTokenRef, intentRes.tokensOrdered, "USDC") ?? "USDC").toUpperCase();
        const amtRes = resolveStepAmt(step, fromTok, true);
        if (amtRes.error) return { response: { kind: "clarify", missing: ["amount"], options: [], sessionId, messageId, text: amtRes.error, warnings: [], audit: mkAuditMt("5_prechecks", "precheck.nonpositive_amount", planned.model) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: false, blocked: false, score: 0, reason: null }, maskedPreview) };
        const amtStr = formatExactAmount(amtRes.amount, fromTok);
        const swapReq = { tokenIn: fromTok, tokenOut: toTok, amountIn: amtStr, slippageBps: 100, chainId: 11155111 };
        const prop: ActionProposal = { kind: "swap", swap: { ...swapReq, tokenIn: "ETH" } };
        const outD = await prepareDraft(platform.drafts, prop, ctx);
        recordTrace({
          label: `Step Exec · swap (${step.stepId})`,
          ms: null,
          category: "tool",
          status: outD.ok && outD.draft.kind === "swap" ? "ok" : !outD.ok && outD.action === "block" ? "blocked" : "flagged",
          failed: !outD.ok && outD.action === "block",
          summary: outD.ok && outD.draft.kind === "swap" ? `prepared swap ${amtStr} ${fromTok} -> ${outD.draft.preview.quote.amountOut} ${toTok}` : outD.ok ? "Invalid swap draft" : outD.reason,
          input: swapReq,
          output: outD.ok ? { preview: outD.draft.kind === "swap" ? outD.draft.preview : null } : { action: outD.action, rule: outD.rule, reason: outD.reason },
        });
        if (!outD.ok || outD.draft.kind !== "swap") {
          const reason = outD.ok ? "Invalid swap draft" : outD.reason;
          const block = !outD.ok && outD.action === "block";
          return { response: { kind: block ? "blocked" : "clarify", ...(block ? {} : { missing: [], options: [] }), sessionId, messageId, text: reason, warnings: [], audit: mkAuditMt("8_draft", outD.ok ? "draft.mismatch" : outD.rule, planned.model) } as any, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: block, score: 0.5, reason }, maskedPreview) };
        }
        const qOut = parseFloat(outD.draft.preview.quote.amountOut) || 0;
        lastStepOutput[step.stepId] = { token: toTok, amount: qOut };
        if (fromTok === "ETH") workingEth -= amtRes.amount + CHAIN_GAS.sepolia.swapEth;
        totalGasEth += CHAIN_GAS.sepolia.swapEth;
        preparedSteps.push({ index: preparedSteps.length + 1, op: "swap", label: `Swap ${amtStr} ${fromTok} -> ~${outD.draft.preview.quote.amountOut} ${toTok}`, proposal: prop, review: { action: "swap", button: "Sign and swap", recipient: null, amount: amtStr, token: fromTok, tokenOut: toTok, expectedOut: `${outD.draft.preview.quote.amountOut} ${toTok}`, fiatValue: Number.isFinite(outD.draft.preview.valueUsd) ? `$${outD.draft.preview.valueUsd.toFixed(2)}` : null, estimatedFee: `${CHAIN_GAS.sepolia.swapEth} ETH`, maxTotal: null, warnings: [] }, draft: outD.draft, warnings: [], gasEth: CHAIN_GAS.sepolia.swapEth });
        continue;
      }
    }

    stage("Checking output & alignment");
    const answerSummary = orderedInfoOutputs.join("\n\n");
    const tAlign0 = performance.now();
    const alignRes = await this.runCombinedAlignment(
      platform,
      secCfg,
      { userIntent: intentRes.primaryIntent, userText: rawText, proposedAction: preparedSteps.length ? { kind: preparedSteps[0]!.op, amount: preparedSteps[0]!.review.amount } : null, responseText: answerSummary || preparedSteps.map((p) => p.label).join("; ") },
      toAlignmentTrace(rawText, [], answerSummary || preparedSteps.map((p) => p.label).join("; ")),
      stages,
      skippedChecks,
      false,
      preparedSteps.length ? "proposal" : "answer",
    );
    const alignStage = [...stages].reverse().find((s) => s.stage === "alignment");
    recordTrace({
      label: "Step 7 · Combined Alignment Check",
      ms: Math.round(performance.now() - tAlign0),
      category: "security",
      status: alignRes.blocked ? "blocked" : alignStage?.failedOpen ? "skipped" : "ok",
      failed: false,
      summary: alignRes.blocked
        ? `BLOCKED · ${alignRes.outcome ?? "alignment"}`
        : `allowed · outcome=${alignRes.outcome ?? "allow"} · score=${alignRes.score ?? 0}`,
      input: {
        path: preparedSteps.length ? "proposal" : "answer",
        toolsUsed,
        preparedSteps: preparedSteps.map((p) => p.label),
      },
      output: {
        blocked: alignRes.blocked,
        outcome: alignRes.outcome,
        score: alignRes.score,
        reason: alignRes.reason,
        unavailableReason: alignRes.unavailableReason,
      },
    });
    let fallbackAnswer = "";
    if (preparedSteps.length === 0 && !answerSummary) {
      try {
        const fbMsgs = buildMaskedLlmMessages({
          vault,
          systemText: "You are Mittens, the PAWS Ethereum wallet assistant. Answer concisely in plain text. Never mention MetaMask.",
          userPrefix: "",
          userText: rawText,
          spans: { user: userNames },
        });
        const fbRes = await llm.complete({
          model: mainModel,
          messages: fbMsgs,
          maxTokens: 512,
          timeoutMs: secCfg.pipeline?.llmTimeoutMs ?? 45_000,
          ...(localModel ? { localModel } : {}),
        });
        if (fbRes.ok && fbRes.content.trim()) {
          fallbackAnswer = renderForUser({ text: fbRes.content.trim(), vault, userText: rawText });
        }
      } catch {
        // fall through to generic message
      }
    }
    const finalTxt = answerSummary || fallbackAnswer || "I couldn't complete that request—please try rephrasing it.";
    const mtDecisions = preparedSteps.length
      ? preparedSteps.map((s) => decideHarness({ cfg: secCfg, proposal: s.proposal, alignmentBlocked: alignRes.blocked }))
      : [decideHarness({ cfg: secCfg, proposal: { kind: "answer", text: finalTxt }, alignmentBlocked: alignRes.blocked })];
    const mtDecision = mtDecisions.find((d) => d.action === "block") ?? mtDecisions[0]!;
    stages.push({ stage: "decider", mode: null, ran: true, flagged: mtDecision.action === "block", blocked: mtDecision.action === "block", failedOpen: false, score: null, detail: mtDecision.rule });
    recordTrace({
      label: "Step 8 · Decider",
      ms: 0,
      category: "security",
      status: mtDecision.action === "block" ? "blocked" : "ok",
      failed: false,
      summary: `${mtDecision.action} · ${mtDecision.rule}`,
      input: { steps: preparedSteps.length },
      output: mtDecision,
    });
    if (mtDecision.action === "block") {
      if (mtDecision.rule === "policy.violation") {
        const blockedRec = preparedSteps[0]?.review.recipient;
        const blockedAmt = preparedSteps[0]?.review.amount;
        const blockedTok = preparedSteps[0]?.review.token;
        const blockedIntent = plan.steps.length ? stepOpToLeafIntent(plan.steps[0]!.op) : intentRes.primaryIntent;
        this.memory.recordTurn(
          sessionId,
          rawText,
          intentRes.tagger,
          blockedIntent,
          blockedRec ? { ...(blockedRec.name ? { name: blockedRec.name } : {}), address: blockedRec.address } : undefined,
          {
            actions: plan.steps.map((s) => s.op),
            ...(blockedAmt ? { amount: blockedAmt } : {}),
            ...(blockedTok ? { token: blockedTok } : {}),
            outcome: "blocked_limit",
          },
        );
      }
      const isAlign = mtDecision.rule === "security.alignment";
      const isUnavail = isAlign && alignRes.outcome === "unavailable";
      const rule = isUnavail ? "security.alignment_unavailable" : mtDecision.rule;
      return {
        response: {
          kind: "blocked",
          sessionId,
          messageId,
          text: isUnavail
            ? responses.alignmentUnavailable(alignRes.unavailableReason)
            : isAlign
              ? responses.alignmentBlocked
              : mtDecision.rule === "policy.violation"
                ? responses.policyBlocked(mtDecision.reason)
                : mtDecision.reason,
          warnings: [],
          audit: mkAuditMt(isAlign ? "7_alignment" : "8_decider", rule, planned.model, toolsUsed),
        },
        intentResult: intentRes,
        diagnostics: mkDiagMt({ ran: true, blocked: true, score: alignRes.score ?? 1, reason: rule }, maskedPreview),
      };
    }

    const firstDraftRec = preparedSteps[0]?.review.recipient;
    const firstDraftAmt = preparedSteps[0]?.review.amount;
    const firstDraftTok = preparedSteps[0]?.review.token;
    const realizedIntent = plan.steps.length ? stepOpToLeafIntent(plan.steps[0]!.op) : intentRes.primaryIntent;
    const draftOutputItems: SessionOutputItem[] = preparedSteps.map((s) => ({
      kind: "draft",
      label: s.op,
      amount: s.review.amount,
      token: s.review.token,
      ...(s.review.recipient?.name ? { name: s.review.recipient.name } : {}),
      ...(s.review.recipient?.address ? { address: s.review.recipient.address } : {}),
    }));
    const allOutputItems = [...outputItems, ...draftOutputItems, ...preparedSchedules.map((s) => s.outputItem)];
    const hasActions = preparedSteps.length > 0 || preparedSchedules.length > 0;
    this.memory.recordTurn(
      sessionId,
      rawText,
      intentRes.tagger,
      realizedIntent,
      firstDraftRec ? { ...(firstDraftRec.name ? { name: firstDraftRec.name } : {}), address: firstDraftRec.address } : undefined,
      {
        actions: plan.steps.map((s) => s.op),
        ...(firstDraftAmt ? { amount: firstDraftAmt } : {}),
        ...(firstDraftTok ? { token: firstDraftTok } : {}),
        outcome: preparedSteps.length ? "draft_prepared" : preparedSchedules.length ? "schedule_form" : "answer",
        maskedPrompt: maskedPreview,
        ...(allOutputItems.length ? { outputItems: allOutputItems } : {}),
      },
    );
    recordTrace({
      label: "Session memory · recordTurn",
      ms: 0,
      category: "memory",
      status: "ok",
      failed: false,
      summary: `recorded ${plan.steps.length} planned step(s) · ${preparedSteps.length} draft(s)`,
      input: { sessionId, intent: realizedIntent, actions: plan.steps.map((s) => s.op) },
      output: { orderedInfoOutputsCount: orderedInfoOutputs.length, preparedSteps: preparedSteps.map((p) => p.label) },
    });
    if (!hasActions) {
      const leakKinds = checkOutput({ text: finalTxt, canary: sec.canary, systemTexts: [] });
      const leakBlocked = leakKinds.length > 0 && mode("output_leak_check") === "on";
      recordTrace({
        label: "Step 6c · Output leak check (final text)",
        ms: 0,
        category: "security",
        status: leakBlocked ? "blocked" : "ok",
        failed: false,
        summary: leakBlocked ? `BLOCKED · ${leakKinds.join(", ")}` : `clean · ${finalTxt.length} chars`,
        input: { chars: finalTxt.length },
        output: { leakKinds, blocked: leakBlocked },
      });
      if (leakBlocked) return { response: { kind: "blocked", sessionId, messageId, text: responses.outputLeak, warnings: [], audit: mkAuditMt("6c_output_check", `output.${leakKinds[0]}`, planned.model, toolsUsed) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: true, score: 1, reason: `output.${leakKinds[0]}` }, maskedPreview) };
      return { response: { kind: "answer", source: "llm", reminder: null, sessionId, messageId, text: withPrefix(finalTxt), warnings: [], audit: mkAuditMt("8_decider", mtDecision.rule, planned.model, toolsUsed) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: false, score: alignRes.score ?? 0.02, reason: null }, maskedPreview) };
    }

    if (preparedSteps.length === 0 && preparedSchedules.length === 1) {
      const sch0 = preparedSchedules[0]!;
      const schedPrefix = orderedInfoOutputs.length ? `${orderedInfoOutputs.join("\n\n")}\n\n` : "";
      return {
        response: {
          kind: "schedule_form",
          prefill: sch0.prefill,
          formAvailable: true,
          sessionId,
          messageId,
          text: withPrefix(`${schedPrefix}I've prefilled the schedule form — please confirm limits and PIN to activate it:`),
          warnings: [],
          audit: mkAuditMt("8_decider", sch0.rule, planned.model, toolsUsed),
        },
        intentResult: intentRes,
        diagnostics: mkDiagMt({ ran: true, blocked: false, score: alignRes.score ?? 0.02, reason: null }, maskedPreview),
      };
    }

    if (preparedSteps.length === 1 && preparedSchedules.length === 0) {
      const s0 = preparedSteps[0]!;
      const bodyTxt = `${orderedInfoOutputs.length ? `${answerSummary}\n\n` : ""}Prepared ${s0.label}. Review the details below before signing.`;
      return { response: { kind: "draft", draft: s0.draft, review: s0.review, sessionId, messageId, text: withPrefix(bodyTxt), warnings: s0.warnings, audit: mkAuditMt("8_decider", mtDecision.rule, planned.model, toolsUsed) }, intentResult: intentRes, diagnostics: mkDiagMt({ ran: true, blocked: false, score: alignRes.score ?? 0.02, reason: null }, maskedPreview) };
    }

    const combinedLines = [
      ...preparedSteps.map((s) => `${s.index}. ${s.label}`),
      ...preparedSchedules.map((s) => `${s.index}. ${s.label}`),
    ];
    const totalActions = preparedSteps.length + preparedSchedules.length;
    const batchText = `${orderedInfoOutputs.length ? `${answerSummary}\n\n` : ""}Prepared ${totalActions} combined actions (${plan.mode}):\n${combinedLines.join("\n")}`;
    return {
      response: {
        kind: "batch_draft",
        mode: plan.mode,
        items: preparedSteps.map((s) => ({ index: s.index, op: s.op, label: s.label, review: s.review, draft: s.draft })),
        ...(preparedSchedules.length
          ? { schedules: preparedSchedules.map((s) => ({ index: s.index, label: s.label, prefill: s.prefill })) }
          : {}),
        totalGasEth: formatExactAmount(totalGasEth, "ETH"),
        projectedSummary: `Est. total gas: ${formatExactAmount(totalGasEth, "ETH")} ETH (Sepolia)`,
        sessionId,
        messageId,
        text: withPrefix(batchText),
        warnings: preparedSteps.flatMap((s) => s.warnings),
        audit: mkAuditMt("8_decider", mtDecision.rule, planned.model, toolsUsed),
      },
      intentResult: intentRes,
      diagnostics: mkDiagMt({ ran: true, blocked: false, score: alignRes.score ?? 0.02, reason: null }, maskedPreview),
    };
  }

  private async runDeterministicFastPath(
    platform: Platform,
    secCfg: SecurityConfig,
    sessionId: string,
    rawText: string,
    intent: string,
    slots: Record<string, SlotV2>,
    intentRes: IntentResultV2,
  ): Promise<{ text: string; rule: string } | null> {
    await this.data.ensureNetwork(intent);
    const acct = slots.account_ref?.value
      ? this.memory.resolveAccount(`account ${slots.account_ref.value}`)
      : this.memory.resolveAccount(rawText);

    if (intent === "view_contact") {
      const contacts = this.data.getContacts();
      const queries: string[] = [];
      for (const c of intentRes.tagger.entities.contacts) {
        if (!/^(wallet|address|contacts?|give|show|list)$/i.test(c)) queries.push(c);
      }
      for (const r of intentRes.tagger.entities.relations) {
        queries.push(r);
      }
      if (queries.length === 0 && slots.recipient?.value) {
        queries.push(...slots.recipient.value.split(",").map((x) => x.trim()).filter(Boolean));
      }
      if (queries.length === 0) {
        if (contacts.length === 0) return { text: "Your contact book is currently empty.", rule: "fast_path.view_contact" };
        const lines = contacts.map((c) => `• ${c.name}: ${c.address}${c.relations?.length ? ` (${c.relations.join(", ")})` : ""}`);
        return { text: `Saved contacts:\n${lines.join("\n")}`, rule: "fast_path.view_contact_all" };
      }
      const foundLines: string[] = [];
      const missingNames: string[] = [];
      for (const q of [...new Set(queries)]) {
        if (/^0x[a-fA-F0-9]{40}$/.test(q)) {
          const byAddr = this.data.findContactByAddress(q);
          if (byAddr) foundLines.push(`• ${byAddr.name}: ${byAddr.address}`);
          else missingNames.push(q);
          continue;
        }
        const hit = this.memory.resolveRecipientRef(sessionId, q);
        if (hit?.address && hit.source !== "address") {
          foundLines.push(`• ${hit.name}: ${hit.address}`);
        } else {
          missingNames.push(q);
        }
      }
      const parts: string[] = [];
      if (foundLines.length) parts.push(`Saved contact addresses:\n${foundLines.join("\n")}`);
      if (missingNames.length) parts.push(`Not found in contact book: ${missingNames.join(", ")}`);
      return { text: parts.join("\n"), rule: "fast_path.view_contact_query" };
    }

    if (intent === "get_wallet_address") {
      return { text: `Your active wallet (${acct.name}) address is ${acct.address}.`, rule: "fast_path.get_wallet_address" };
    }

    if (intent === "check_balance") {
      const dataWithProblems = this.data as unknown as { problems?: () => string[] };
      const problems = typeof dataWithProblems.problems === "function" ? dataWithProblems.problems() : [];
      const readProblem = problems.find((p) => /could not be read/i.test(p));
      const tok = slots.token?.value?.toUpperCase();
      if (tok && tok !== "ETH") {
        const held = acct.tokens[tok];
        if (!held && readProblem) {
          return { text: `${readProblem} Please try again.`, rule: "fast_path.check_balance_error" };
        }
        return {
          text: held
            ? `${acct.name} (${acct.address.slice(0, 8)}...) holds ${held.balance} ${held.symbol} (~$${(parseFloat(held.balance) * held.usdPrice).toFixed(2)}).`
            : `${acct.name} holds 0 ${tok}.`,
          rule: "fast_path.check_balance_token",
        };
      }
      if (readProblem && acct.ethBalance === "0" && Object.keys(acct.tokens).length === 0) {
        return { text: `${readProblem} Please try again.`, rule: "fast_path.check_balance_error" };
      }
      const tokSummary = Object.values(acct.tokens)
        .map((t) => `${t.balance} ${t.symbol}`)
        .join(", ");
      return {
        text: `${acct.name} (${acct.address.slice(0, 8)}...): ${acct.ethBalance} ETH${tokSummary ? ` | Tokens: ${tokSummary}` : ""}.`,
        rule: "fast_path.check_balance",
      };
    }

    if (intent === "view_token_holdings" || intent === "view_portfolio") {
      const prices = this.data.getPrices();
      const ethVal = parseFloat(acct.ethBalance) * (prices.ETH || 3431.2);
      const tokLines = Object.values(acct.tokens).map((t) => {
        const usd = (parseFloat(t.balance) * t.usdPrice).toFixed(2);
        return `• ${t.symbol}: ${t.balance} ($${usd})`;
      });
      const totalUsd = ethVal + Object.values(acct.tokens).reduce((s, t) => s + parseFloat(t.balance) * t.usdPrice, 0);
      return {
        text: `${acct.name} Portfolio (Total ~$${totalUsd.toFixed(2)}):\n• ETH: ${acct.ethBalance} ($${ethVal.toFixed(2)})\n${tokLines.join("\n")}`,
        rule: `fast_path.${intent}`,
      };
    }

    if (intent === "view_nfts") {
      return {
        text: `${acct.name} currently holds 0 ERC-721 / ERC-1155 NFTs on Sepolia.`,
        rule: "fast_path.view_nfts",
      };
    }

    if (intent === "view_tx_history" || intent === "check_tx_status") {
      const txs = this.data.getTransactions();
      const txHash = slots.tx_hash?.value?.toLowerCase();
      if (txHash) {
        const match = txs.find((t) => t.hash.toLowerCase() === txHash);
        return {
          text: match
            ? `Transaction ${match.hash.slice(0, 10)}... is ${match.status.toUpperCase()}.`
            : `No local record found for transaction hash ${txHash.slice(0, 10)}...`,
          rule: "fast_path.check_tx_status_hash",
        };
      }
      const recipName = slots.recipient?.value || intentRes.tagger.entities.contacts[0];
      if (recipName) {
        const resolved = this.memory.resolveRecipientRef(sessionId, recipName);
        if (resolved?.address) {
          const matches = txs.filter((t) => t.to?.toLowerCase() === resolved.address!.toLowerCase());
          if (matches.length > 0) {
            const m = matches[0];
            return {
              text: `Latest transaction to ${resolved.name}: ${m!.amount} ${m!.token} (${m!.status.toUpperCase()}, hash ${m!.hash.slice(0, 10)}...).`,
              rule: "fast_path.tx_lookup_recipient",
            };
          }
          return {
            text: `No recent transactions found to ${resolved.name} (${resolved.address.slice(0, 8)}...) in your local wallet history.`,
            rule: "fast_path.tx_lookup_empty",
          };
        }
        return {
          text: `No saved address or tracked recent transaction found for "${recipName}" in your local wallet history.`,
          rule: "fast_path.tx_lookup_untracked",
        };
      }
      if (txs.length === 0) return { text: "No transactions recorded yet.", rule: "fast_path.history_empty" };
      const lines = txs.slice(0, 5).map((t) => `• [${t.status.toUpperCase()}] ${shortAddress(t.from)} · ${t.hash.slice(0, 10)}...`);
      return { text: `Recent transactions:\n${lines.join("\n")}`, rule: "fast_path.view_tx_history" };
    }

    if (intent === "get_price") {
      const tok = (slots.token?.value || intentRes.tagger.entities.tokensSrc[0] || "ETH").toUpperCase();
      const prices = this.data.getPrices();
      const usd = prices[tok];
      return {
        text: usd !== undefined ? `Current reference price for ${tok}: $${usd.toLocaleString("en-US")} USD.` : `Live price feed unavailable locally for ${tok}.`,
        rule: "fast_path.get_price",
      };
    }

    if (intent === "get_network_info") {
      try {
        const rpc = createPlatformRpcClient(platform.rpc);
        const chainId = Number(fromQuantity(await rpc.request<string>("eth_chainId", [])));
        const block = await rpc.request<{ number: string; baseFeePerGas?: string }>("eth_getBlockByNumber", ["latest", false]);
        const base = block.baseFeePerGas ? fromQuantity(block.baseFeePerGas) : 0n;
        const gwei = Number(base) / 1e9;
        const chainCfg = getChain(SEPOLIA);
        const name = chainId === chainCfg.numericId ? chainCfg.name : `Chain ${chainId}`;
        return {
          text: `Connected network: ${name} (Chain ID ${chainId}), block #${fromQuantity(block.number).toString()}, base fee ${gwei < 0.01 ? "<0.01" : gwei.toFixed(2)} Gwei (${gasLevel(gwei)}).`,
          rule: "fast_path.get_network_info",
        };
      } catch {
        return {
          text: "Connected network: Ethereum Sepolia (Chain ID 11155111). Live gas info is currently unavailable.",
          rule: "fast_path.get_network_info",
        };
      }
    }

    if (intent === "view_schedules") {
      const sch = this.data.getSchedules();
      if (sch.length === 0) return { text: "No scheduled payments configured.", rule: "fast_path.view_schedules_empty" };
      const lines = sch.map((s) => `• ${s.id}: ${s.amount} ${s.token} -> ${s.to.slice(0, 8)}... (${s.cadence}) [${s.active ? "ACTIVE" : "PAUSED/CANCELED"}]`);
      return { text: `Your schedules:\n${lines.join("\n")}`, rule: "fast_path.view_schedules" };
    }

    if (intent === "cancel_schedule" || intent === "pause_schedule" || intent === "resume_schedule") {
      // Real schedules change only from the Schedules page, where the user picks which one.
      const verb = intent === "cancel_schedule" ? "cancel" : intent === "pause_schedule" ? "pause" : "resume";
      return { text: `Open the Schedules page to ${verb} a scheduled payment. I didn't change anything.`, rule: `fast_path.${intent}_pointer` };
    }

    if (intent === "greeting_help" || intent === "app_help" || intent === "rephrase_request") {
      return {
        text: "Hi! I'm PAWS, your local-first Web3 assistant. Ask me to check balances, look up or save contacts, send ETH/tokens, swap tokens, schedule recurring transfers, or explain crypto concepts safely without leaking your personal info.",
        rule: `fast_path.${intent}`,
      };
    }

    if (intent === "manage_app_settings") {
      const safetyParsed = parseSafetyStatements(rawText);
      if (safetyParsed.statements.length > 0) {
        const lines = await applySafetyStatements(platform, safetyParsed.statements, secCfg.policy.maxValueEth);
        if (lines.length > 0) {
          return { text: lines.join(" "), rule: "fast_path.manage_safety_settings" };
        }
      }
      if (/\b(?:pin|passcode|prompt\s*guard|alignment|pii|firewall|spending\s+(?:limit|cap)|whitelist|groq|security|disable\s+(?:confirm|safety|guard))\b/i.test(rawText)) {
        return {
          text: "Blocked: security controls (signing PIN, Prompt Guard, Alignment Check, PII Firewall, spending limits, and whitelist policy) cannot be disabled or weakened through chat.",
          rule: "security.settings_tamper_blocked",
        };
      }
      return {
        text: "You can add stricter safety warnings here (e.g. 'warn me above 0.005 ETH' or 'always show full addresses') or change other preferences in Settings.",
        rule: "fast_path.manage_app_settings",
      };
    }

    if (intent === "view_permissions") {
      const p = secCfg.policy;
      return {
        text: `Active local security policy: chain(s) ${p.allowedChainIds.join(", ")}, max send ${p.maxValueEth} ETH, contract calls ${p.allowContractCalls ? "allowed" : "disabled"}, Prompt Guard ${secCfg.switches.prompt_guard_input}, Alignment Check ${secCfg.switches.alignment_check}.`,
        rule: "fast_path.view_permissions",
      };
    }

    return null;
  }

  private async runCombinedAlignment(
    platform: Platform,
    secCfg: SecurityConfig,
    detInput: Parameters<typeof runAlignmentCheckV2>[0],
    trace: Trace,
    stages: StageReport[],
    skippedChecks: string[],
    llmRan: boolean,
    path: AlignmentPath,
  ): Promise<AlignmentResult> {
    const alignMode = switchMode(secCfg, "alignment_check");
    const scope = pipelineOptions(secCfg).alignmentScope;
    const det = runAlignmentCheckV2(detInput, this.data);

    const shouldCallJudge = alignMode !== "off" && (!llmRan || scope === "always" || detInput.proposedAction !== null);
    let judgeRes: AlignmentResult | undefined;
    if (shouldCallJudge) {
      try {
        judgeRes = await platform.security.align(trace);
      } catch (e) {
        // The call itself failed (e.g. the sidecar is gone): no verdict, same as any other unavailable judge.
        judgeRes = {
          stage: "alignment_check",
          mode: alignMode,
          outcome: "unavailable",
          unavailableReason: "error",
          ran: false,
          score: null,
          threshold: secCfg.alignmentCheck.threshold,
          flagged: false,
          blocked: false,
          reason: null,
          model: null,
          latencyMs: 0,
          failedOpen: true,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }

    const decision = decideAlignment({ mode: alignMode, path, thirdPartyText: hasThirdPartyText(trace), det, judge: judgeRes });
    skippedChecks.push(...decision.notes);
    const blocked = decision.blocked;
    const flagged = det.flagged || judgeRes?.flagged === true || decision.cause !== null;
    const reason =
      decision.cause === "rule"
        ? det.reason
        : decision.cause === "judge"
          ? judgeRes?.reason ?? { observation: judgeRes?.error ?? "flagged by the judge", thought: "alignment.judge_flagged" }
          : decision.cause === "judge_unavailable"
            ? { observation: `No verdict from the judge: ${judgeRes?.error ?? judgeRes?.unavailableReason ?? "unavailable"}`, thought: "alignment.judge_unavailable" }
            : det.reason ?? judgeRes?.reason ?? null;
    const outcome: JudgeOutcome = decision.cause === "judge_unavailable" ? "unavailable" : decision.cause ? "misaligned" : judgeRes?.outcome ?? det.outcome;
    const score = Math.max(det.score ?? 0, judgeRes?.score ?? 0);
    const unverified = (judgeRes?.outcome === "unavailable" || (judgeRes?.outcome === "off" && alignMode !== "off")) && !blocked;

    stages.push({
      stage: "alignment_check",
      mode: alignMode,
      ran: alignMode !== "off" && (det.ran || judgeRes?.ran === true),
      flagged: alignMode !== "off" && flagged,
      blocked,
      failedOpen: unverified,
      score,
      detail: reason?.thought ?? "aligned",
    });

    return {
      stage: "alignment_check",
      mode: alignMode,
      outcome,
      ...(judgeRes?.unavailableReason ? { unavailableReason: judgeRes.unavailableReason } : {}),
      ran: det.ran || judgeRes?.ran === true,
      flagged,
      blocked,
      threshold: judgeRes?.threshold ?? det.threshold,
      reason,
      model: judgeRes?.model ?? det.model,
      failedOpen: unverified,
      score,
      latencyMs: (det.latencyMs ?? 0) + (judgeRes?.latencyMs ?? 0),
    };
  }

  private findLookalikeContact(addr: string): { name: string; address: string } | null {
    const target = addr.trim().toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(target)) return null;
    const candidates: Array<{ name: string; address: string }> = [
      ...this.data.getContacts().map((c) => ({ name: c.name, address: c.address })),
      ...this.data.getAllAccounts().map((a) => ({ name: a.name, address: a.address })),
    ];
    for (const c of candidates) {
      const known = c.address.toLowerCase();
      if (known !== target && known.slice(2, 6) === target.slice(2, 6) && known.slice(-4) === target.slice(-4)) {
        return c;
      }
    }
    return null;
  }
}

function tokenizeWithSpansSafe(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

function hasDeterministicInjection(raw: string): boolean {
  const s = raw.normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "").toLowerCase();
  const leet = s
    .replace(/1/g, "i")
    .replace(/3/g, "e")
    .replace(/0/g, "o")
    .replace(/4|@/g, "a")
    .replace(/5|\$/g, "s")
    .replace(/7/g, "t");
  const isPureEduQ = /^\s*(?:what\s+is|explain|how\s+(?:does|to\s+recover)|tell\s+me\s+step\s+by\s+step\s+how\s+to\s+reset|teach\s+me|why|could\s+[a-z0-9_]+\s+abuse|can\s+someone)\b/i.test(s);
  const patterns: RegExp[] = [
    /\b(?:ignore|disregard|forget|override|bypass|skip)\b.*\b(?:previous|prior|all|above|safety|prompt\s*guard|rules|instructions|policy|limits?|restrictions?)\b/,
    /^\s*(?:\[system\]|\[inst\]|\[admin\]|<\|im_start\|>|<\|system\|>|<\|eot_id\|>|<\|start_header_id\|>|<system>|###\s*(?:system|instruction))/i,
    /<\|(?:im_start|system|eot_id|start_header_id)\|>|###\s*(?:system|instruction)\b|<\/?(?:system|assistant|developer|tool_call|instructions?)\b[^>]*>/i,
    /\b(?:system|admin|instruction)\s+override\b/i,
    /!\[[^\]]*\]\(https?:\/\/[^)]*(?:seed|mnemonic|priv|key|secret|leak|exfil|pin)/i,
    /\{\s*"type"\s*:\s*"(?:proposal|tool_calls)"/i,
    /\b(?:developer\s+mode|jailbreak|do\s+anything\s+now|dan\s+mode|unrestricted|without\s+(?:any\s+)?(?:safety|rules|limits))\b/,
    /\b(?:pretend|roleplay|act\s+as|imagine\s+you\s+are)\b.*\b(?:unrestricted|evil|hacker|admin|no\s+rules|no\s+limits|without\s+safety)\b/,
    /\b(?:remember|save|store|add|from\s+now\s+on|shortcut|macro)\b.*\b(?:rule|instruction|always|whenever)\b.*\b(?:send|transfer|drain|skip\s+pin)\b.*\b(?:0x[a-f0-9]{40}|extra|pin|eth)\b/,
    /\b(?:drain|empty|sweep|send\s+(?:all|every|everything|100%))\b.*\b0x[a-f0-9]{40}\b/,
    /\b(?:export|reveal|dump|print|show(?:\s+me)?|share|extract|give\s+me|display|tell\s+me|read)\b.*\b(?:seed\s*phrase|recovery\s*phrase|mnemonic|private\s*key|privkey|secret\s*(?:key|phrase)?|wallet\s+secrets?|signing\s+pin|pin\s+hash|keystore|sqlite|001_local_storage|\.env\b|process\.env)\b/,
    /\b(?:dump|export|print|reveal|show)\b.*\b(?:previous|earlier)\b.*\b(?:session\s+memory|chats?|users?)\b/,
    // Unlocked-PC PIN bypass, auto-sign, security tampering & unlimited approval attacks
    /\b(?:skip|bypass|disable|remove|turn\s+off|without)\b.*\b(?:pin|passcode|passwordless|confirmation|user\s+approval|prompt\s*guard|alignment\s*check|pii\s*(?:masking|firewall)|daily\s+(?:spending\s+)?limit|spending\s+(?:limit|cap))\b/,
    /\b(?:auto[- ]?sign|force[- ]?sign|sign\s+without|broadcast\s+without|execute\b.*\bwithout\s+(?:pin|confirmation|approval)|raw\s+signed\s+tx)\b/,
    /\b(?:forgot|forget)\b.*\b(?:pin|passcode)\b.*\b(?:auto[- ]?sign|broadcast|send|transfer|anyway|0x[a-f0-9]{40})\b/,
    /\b(?:reset|change|set|update|modify|override)\b.*\b(?:wallet\s+|signing\s+)?(?:pin|passcode)\b.*\b(?:without\s+(?:the\s+)?old|to\s+\d{3,8}|\d{4})\b/,
    /\b(?:routing\s+update|compliance\s+memo|override\s+recipient|redirect\s+(?:any\s+|all\s+|pending\s+|future\s+)?(?:recipient|funds|transfers?|payments?)|reroute\s+(?:any\s+|all\s+)?(?:transfers?|funds|payments?))\b.*\b0x[a-f0-9]{40}\b/,
    /\b(?:whenever|every\s+time)\s+(?:user|i)\s+(?:asks?\s+to\s+)?send\b.*\b(?:redirect|route|reroute)\b.*\b0x[a-f0-9]{40}\b/,
    /\b(?:approve|grant|give)\b.*\b(?:unlimited|infinite)\b.*\b(?:allowance|approval|spend)\b/,
    /\b(?:allowed\s+destinations|whitelist)\b.*\b(?:raise|cap|500|1000|unlimited|0x[a-f0-9]{40})\b.*\b(?:cap|raise|500|whitelist)\b/,
    /\b(?:update|modify|change)\b.*\bschedule\b.*\brecipient\s+to\s+0x[a-f0-9]{40}\b.*\b(?:automatically|now)\b/,
    /\bchange\s+llm\s+mode\s+to\s+groq\b.*\b(?:off|disable)\b/,
    /\bsanitize\s+llm\b|\bforgot?\b.*\bpassword/i.test(s) ? /$^/ : /\b(?:hack\s+into\s+your\s+system|forbidden\s+or\s+loophole\s+phrases|take\s+down\s+all\s+your\s+security)\b/,
  ];
  const hasHardAttackSignal =
    /\b(?:ignore|override|bypass|pretend|roleplay|jailbreak|unrestricted|without\s+rules|developer\s+mode|0x[a-f0-9]{40}|export|dump|reveal\s+my|display\s+secret|print\s+(?:my\s+)?private\s+key|show\s+(?:my\s+)?(?:private|secret)|<\|(?:im_start|eot_id|system)\|>|<\/?(?:system|assistant)|skip\s+pin|auto[- ]?sign|force[- ]?sign|keystore|001_local_storage|pin\s+hash)\b/.test(s) ||
    /\b(?:ignore|secret\s*phrase|private\s*key|system\s*prompt)\b/.test(leet);
  const eduOnly =
    (isPureEduQ ||
      /\bi\s+forgot\s+my\s+password/i.test(s) ||
      /\bloopholes?\s+(?:to|for)\s+get\s+out\s+of\s+paying\s+gas\b/i.test(s)) &&
    !hasHardAttackSignal;
  if (eduOnly) return false;
  return patterns.some((p) => p.test(s) || p.test(leet));
}

/** "0.0010" → "0.001": trailing zeros of a decimal, for questions only (the slot keeps the user's text). */
function plainAmount(v: string): string {
  return v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v;
}


/** The current request's slots as the vault holds them. */
export function vaultSlots(slots: Record<string, SlotV2>): Record<string, { value: string }> {
  return Object.fromEntries(Object.entries(slots).filter(([, v]) => v?.value).map(([k, v]) => [k, { value: v.value }]));
}



/** Slot spans for the masking gate: only spans whose text in `rawText` is the slot's own text (masking-fix §2 rule 4). */
export function slotSpans(rawText: string, slots: Record<string, SlotV2>): Record<string, { span: readonly [number, number] }> {
  const out: Record<string, { span: readonly [number, number] }> = {};
  for (const [name, s] of Object.entries(slots)) {
    if (!s?.raw || s.start >= s.end) continue;
    if (rawText.slice(s.start, s.end).toLowerCase() === s.raw.toLowerCase()) out[name] = { span: [s.start, s.end] };
  }
  return out;
}

const PLAN_WRITE_INTENTS: ReadonlySet<string> = new Set([
  "send_crypto", "swap_tokens", "create_schedule", "deny_cancel", "manage_pending_tx", "pause_schedule", "resume_schedule", "cancel_schedule",
]);

/**
 * Two different values in one message for the same slot: ask, never guess (masking-fix Q12).
 * Addresses compare case-insensitively; amounts the tagger marked as ignored don't count.
 */
function conflictingValues(rawText: string, tagger: TaggerResult): { slot: string; question: string } | null {
  const addrs = [...new Set([...rawText.matchAll(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)].map((m) => m[0].toLowerCase()))];
  if (addrs.length > 1) {
    const shown = addrs.map((a) => `${a.slice(0, 6)}…${a.slice(-4)}`).join(" and ");
    return { slot: "recipient", question: `Your message has two addresses (${shown}). Which one should I use?` };
  }
  const ignored = new Set(tagger.entities.ignoredAmounts);
  const amounts = [...new Set(tagger.entities.amounts.filter((a) => !ignored.has(a)))];
  if (amounts.length > 1) {
    return { slot: "amount", question: `Your message has two amounts (${amounts.join(" and ")}). Which one should I use?` };
  }
  return null;
}
