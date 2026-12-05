/**
 * Platform over the sidecar, for the terminal: the same bridge methods platform/tauri.ts uses, minus
 * what only Rust has (encrypted storage, tracked transactions, the scheduler). Those members are left
 * out, so the pipeline falls back exactly as it would without them (e.g. view_schedules falls through).
 */
import type { Account, Platform, WalletSummary } from "../../src/platform/types";
import { pipelineOptions, type PipelineOptions, type SecurityConfig } from "../../src/security/switches";
import type { LocalData } from "./storage";
import type { Sidecar } from "./sidecar";
import type { ZkCredential, ZkFetch } from "../../src/llm/routstr";
import { withFallbackOrder, type FallbackQuestions } from "../../src/llm/fallbackOrder";
import { prepareZk, recordClosed, type ZkFlowOptions, type ZkOutcome, type ZkRoute } from "../../src/llm/zkapiFlow";
import { zkPins } from "../../src/llm/zkapiPins";
import { logger } from "../../src/utils/logger";
import { clean } from "./render";
import type { Terminal } from "./terminal";

/** The fallback order's questions at the terminal; without one (batch, scripts) every answer is no. */
export function terminalQuestions(term: Terminal | null): FallbackQuestions {
  if (!term) return { nearKey: async () => false, openRouter: async () => false };
  return {
    nearKey: (reason) =>
      term.confirm(`The PAWS node can't answer this (${clean(reason)}). Use your own NEAR AI key instead? Still attested and end-to-end encrypted, but NEAR sees the request come from your account.`),
    openRouter: (reason) =>
      term.confirm(`NEAR AI isn't available (${clean(reason)}). Use OpenRouter instead? It has no attestation or end-to-end encryption; your question stays masked.`),
  };
}

const SEPOLIA = "eip155:11155111";

interface WalletView {
  name: string;
  accounts: { index: number; name: string; address: string; derivationPath: string }[];
}

/** Pipeline options the CLI overrides on top of the config file (ablation of non-switch options). */
export type PipelineOverrides = Partial<Pick<PipelineOptions, "fastPath" | "alignmentScope" | "maxRepairs" | "maxNetworkRetries">>;

const notHere = (what: string) => async (): Promise<never> => {
  throw new Error(`${what} is not available in the terminal harness`);
};

export function sidecarPlatform(
  sc: Sidecar,
  overrides: PipelineOverrides = {},
  walletCore?: Pick<LocalData, "call">,
  questions: FallbackQuestions = terminalQuestions(null),
): Platform {
  const complete = withFallbackOrder((req) => sc.call("llm.complete", req), questions);
  const accountsOf = async (name: string): Promise<Account[]> => {
    if (!walletCore) return [];
    const w = await walletCore.call<WalletView>("wallet.accounts", { name });
    return w.accounts.map((a) => ({ chainId: SEPOLIA, address: a.address, derivationPath: a.derivationPath }));
  };
  return {
    wallet: {
      async listWallets(): Promise<WalletSummary[]> {
        if (!walletCore) return [];
        const list = await walletCore.call<{ name: string; unlocked: boolean }[]>("wallet.list");
        // A locked wallet's accounts can't be read without its PIN; it is listed with none.
        return Promise.all(list.map(async (w) => ({ id: w.name, name: w.name, createdAt: "", accounts: w.unlocked ? await accountsOf(w.name).catch(() => []) : [] })));
      },
      getAccounts: (walletId) => accountsOf(walletId),
    },
    signing: { requestSignature: notHere("Platform.signing") },
    llm: { plan: notHere("Platform.llm.plan") },
    storage: { get: notHere("Platform.storage"), set: notHere("Platform.storage") },
    rpc: {
      request: (method, params) => {
        const publicRead = (params.length === 0 && ["eth_chainId", "eth_blockNumber", "eth_maxPriorityFeePerGas"].includes(method))
          || (method === "eth_getBlockByNumber" && params.length === 2 && params[0] === "latest" && params[1] === false);
        if (!walletCore && !publicRead) return Promise.reject(new Error("Open an encrypted wallet profile for scoped RPC reads."));
        return sc.call("rpc.read", { method, params });
      },
      ...(walletCore ? {
        resolveEns: (name: string) => sc.call<string | null>("network.resolveEns", { name }),
        transactionStatus: (hash: string) => sc.call<Awaited<ReturnType<NonNullable<Platform["rpc"]["transactionStatus"]>>>>("send.status", { hash }),
      } : {}),
    },
    security: {
      async config(): Promise<SecurityConfig> {
        const cfg = await sc.call<SecurityConfig>("security.config");
        return { ...cfg, pipeline: { ...pipelineOptions(cfg), ...overrides } };
      },
      guard: (text, stage) => sc.call("security.guard", { text, stage }),
      align: (trace) => sc.call("security.align", { trace }),
    },
    drafts: {
      ...(walletCore ? { agentStatus: async (req: { wallet: string }) => {
        await sc.rpcReady();
        return walletCore.call<{ address: string; balanceWei: string; enabled: boolean }>("wallet.agentStatus", req);
      } } : {}),
      quoteSwap: walletCore ? (req) => sc.call("swap.quote", req) : notHere("Wallet-authorized quotes without an open profile"),
      prepareSend: walletCore ? (req) => sc.call("send.prepare", req) : notHere("Send preparation without an open profile"),
      prepareSwap: walletCore
        ? (req) => sc.call("swap.prepare", req) // atomic when the sender is the Agent Account (Rust decides)
        : notHere("Swap preparation without an open profile"),
    },
    web: { search: (query) => sc.call("web.search", { query }) },
    prices: { get: () => sc.call("price.get") },
    llmRemote: {
      complete: async (req) => {
        if (walletCore) await payWithNote(sc, walletCore);
        return complete(req);
      },
      warm: () => sc.call("llm.warm"),
    },
    pause: { status: () => sc.call("pause.status") },
  };
}

/**
 * Before an LLM call with an open profile: the same zkAPI flow as the app (src/llm/zkapiFlow.ts), with the note's
 * operations in paws-storage (Rust) and the route and chain reads in the sidecar. It never throws: without a usable
 * note the route refuses the call and the fallback order goes on (each step asked).
 */
export async function payWithNote(sc: Pick<Sidecar, "call">, walletCore: Pick<LocalData, "call">, opts: ZkFlowOptions = {}): Promise<ZkOutcome | null> {
  const pins = zkPins();
  if (!pins) return null;
  let out: ZkOutcome;
  try {
    out = await prepareZk(
      zkRoute(sc),
      { op: (o) => walletCore.call("zkapi", o) },
      {
        chainId: () => sc.call("internal.network.read", { operation: "chainId" }),
        code: (address) => sc.call("internal.network.read", { operation: "recipientCode", address, block: "latest" }),
        vault: (call) => sc.call("internal.network.read", { operation: "zkapiVault", call }),
      },
      pins,
      opts,
    );
  } catch (e) {
    out = { mode: "unpaid", reason: e instanceof Error ? e.message.slice(0, 200) : "error" };
  }
  if (out.notice) logger.warn(`[zkapi] ${out.notice}`);
  if (out.mode === "unpaid" && out.reason !== "no zkAPI note") logger.info(`[zkapi] not paying with the note: ${out.reason}`);
  return out;
}

/** The sidecar's route operations for the zkAPI flow. */
export function zkRoute(sc: Pick<Sidecar, "call">): ZkRoute {
  return {
    zkState: () => sc.call("internal.zkapi.state"),
    zkUse: (c: ZkCredential) => sc.call("internal.zkapi.use", c),
    zkRecorded: (nonceC: string) => sc.call("internal.zkapi.recorded", { nonceC }),
    zkEnd: () => sc.call("internal.zkapi.end"),
    zkRenew: async () => (await sc.call("internal.zkapi.renew")) === true,
    zkHold: (reason: string | null) => sc.call("internal.zkapi.hold", { reason }),
    zkFetch: (f: ZkFetch) => sc.call("internal.zkapi.fetch", f),
  };
}

/**
 * On a session's exit: end the open paid connection and save what was seen on it in the journal, so the next run
 * settles it exactly instead of as a connection from an earlier run. Best effort: it never blocks the exit.
 */
export async function settleOnExit(sc: Sidecar, walletCore: Pick<LocalData, "call">): Promise<void> {
  if (!zkPins()) return;
  try {
    await sc.call("internal.zkapi.end");
    await recordClosed(zkRoute(sc), { op: (o) => walletCore.call("zkapi", o) });
  } catch (e) {
    logger.warn(`[zkapi] the open connection's records were not saved at exit (${e instanceof Error ? e.message.slice(0, 120) : "error"})`);
  }
}
