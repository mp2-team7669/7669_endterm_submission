/** Building the pipeline agent on the sidecar, and the start-up lines every pipeline command prints. */
import { createPipelineAgentV2 } from "../../src/pipeline/harness/agent";
import { platformTransport } from "../../src/pipeline/harness/transport";
import { nodeAssetSource } from "../../src/pipeline/intent";
import type { PreferenceProvider } from "../../src/pipeline/prefs/provider";
import type { Contacts } from "../../src/contacts";
import type { LlmStatus, LlmTransport } from "../../src/schemas/harness";
import { switchModes, type Mode, type SecurityConfig, type SwitchName } from "../../src/security/switches";
import { pickAccount, unlockWallet } from "./actions";
import { ablation, maxCalls, type Args } from "./args";
import { budgetTransport, offlineModel, type BudgetedTransport } from "./llm";
import { modelState } from "./models";
import { settleOnExit, sidecarPlatform, terminalQuestions } from "./platform";
import { clean } from "./render";
import { Sidecar } from "./sidecar";
import { unlockLocalData, type LocalData } from "./storage";
import type { Terminal } from "./terminal";

export const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * The terminal version has NO contacts feature (user decision 2026-11-24; docs/decisions/terminal-no-contacts.md).
 * Not a file, not an in-memory list: this source holds nothing, takes nothing and can't be filled, so
 * there is no address book on the laptop for someone at the keyboard (or with your user account) to
 * pull out of the process or the disk. Every lookup finds nothing: a name gets "what's the address?",
 * and sends use a 0x address. The pipeline keeps its contacts support for the app's encrypted store.
 */
export const NO_CONTACTS: Contacts = Object.freeze({
  findByName: async () => [],
  findByAddress: async () => null,
  list: async () => [],
});

export type PipelineAgent = ReturnType<typeof createPipelineAgentV2>;

export interface AgentSetup {
  agent: PipelineAgent;
  /** null with --fake-llm or a given transport (no real calls to count). */
  budget: BudgetedTransport | null;
}

/**
 * The pipeline agent over an existing sidecar: real NEAR (with the per-run cap), --fake-llm, or `transport`.
 * With `prefs`, preferences from chat are suggested and saved settings reach the system message.
 */
export function makeAgent(args: Args, sc: Sidecar, transport?: LlmTransport, prefs?: PreferenceProvider, walletCore?: Pick<LocalData, "call">, term: Terminal | null = null): AgentSetup {
  const platform = sidecarPlatform(sc, ablation(args).overrides, walletCore, terminalQuestions(term));
  let budget: BudgetedTransport | null = null;
  if (!transport) {
    if (args.b.has("--fake-llm")) transport = offlineModel();
    else transport = budget = budgetTransport(platformTransport(platform.llmRemote!), maxCalls(args));
  }
  // The pipeline (harness_v2), as in the app. `prefs` reached only the removed v1 pipeline.
  // The terminal's platform has no address book yet, so v2's contact saves say they're unavailable.
  const agent = createPipelineAgentV2({ platform, assets: nodeAssetSource(), transport, timezone, taggerOnly: !args.b.has("--fake-llm"), paymentLinks: true, gifts: true, tokens: true });
  return { agent, budget };
}

export const newSidecar = (args: Args): Sidecar => new Sidecar({ env: ablation(args).env, verbose: args.b.has("--verbose") });

export interface PipelineSetup extends AgentSetup {
  sc: Sidecar;
  ctx: { wallet: string; from: string } | null;
  /** The encrypted local data opened for --wallet, or null (then a token reply opens it on demand). */
  walletCore: LocalData | null;
  close(): Promise<void>;
}

/** Sidecar + agent, and (with --wallet) the wallet opened for drafts. Used by ask, batch and inspect. */
export async function pipeline(args: Args, term: Terminal | null, transport?: LlmTransport): Promise<PipelineSetup> {
  const sc = newSidecar(args);
  let walletCore: LocalData | undefined;
  async function close() {
    if (walletCore) await settleOnExit(sc, walletCore);
    sc.stop();
    await walletCore?.stop();
  }
  try {
    let ctx: PipelineSetup["ctx"] = null;
    const wallet = args.v.get("--wallet");
    if (wallet) {
      if (args.b.has("--no-storage") || !term) {
        throw new Error("Using --wallet requires an interactive terminal and the encrypted device profile. Run without --no-storage.");
      }
      walletCore = await unlockLocalData(term);
      sc.useWalletCore(walletCore);
      await unlockWallet(walletCore, term, wallet);
      ctx = { wallet, from: await pickAccount(walletCore, wallet, args.v.get("--account")) };
    }
    return { sc, ...makeAgent(args, sc, transport, undefined, walletCore, term), ctx, walletCore: walletCore ?? null, close };
  } catch (e) {
    term?.close();
    await close();
    throw e;
  }
}

export async function printWarm(sc: Sidecar): Promise<void> {
  process.stdout.write("Starting Tor and checking the models' attestation (no prompt is sent)… ");
  const s = await sc.call<LlmStatus>("llm.warm");
  console.log(`Tor ${s.tor}, Routstr node ${s.node.configured ? `configured (connection ${s.node.connection})` : "NOT configured (set PAWS_ROUTSTR_URL, PAWS_ROUTSTR_PUBKEY in .env.local)"}`);
  if (s.node.detail) console.log(`  node: ${clean(s.node.detail)}`);
  if (s.webSearch) console.log(`Web search: ${s.webSearch === "available" ? "available" : s.webSearch === "no_key" ? "off (set TAVILY_API_KEY in .env.local)" : "the last search failed"}`);
  for (const [m, a] of Object.entries(s.attested)) console.log(`  ${a.ok ? "attested" : "ATTESTATION FAILED"}  ${clean(m)}  ${clean(a.detail)}`);
}

export function printSwitches(cfg: SecurityConfig, flagged: Partial<Record<SwitchName, Mode>>): void {
  const off = Object.entries(switchModes(cfg)).filter(([, m]) => m !== "on");
  console.log(off.length ? `Ablation: ${off.map(([k, m]) => `${k}=${m}`).join(", ")}` : "All security switches on.");
  if (Object.keys(flagged).length) console.log(`  (from flags: ${Object.keys(flagged).join(", ")})`);
  // harmful_request no longer blocks (config/dropped_intents.json), so a missing guard must be visible at startup.
  // DECISION(prompt-guard-release): whether a release build may start without it
  if (switchModes(cfg).prompt_guard_input !== "off" && !modelState(cfg).guard.installed) {
    console.log("Prompt Guard: not installed: input checks are skipped (pnpm harness models pull guard)");
  }
}
