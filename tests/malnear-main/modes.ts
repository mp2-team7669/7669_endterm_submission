/**
 * The three ways to run PAWS under the NEAR desk. The pipeline code is the same in all three; what
 * changes is what sits UNDER it (wallet, chain, Rust gate). Every run records its mode and the gaps
 * listed here in meta.json and report.md, so a finding is never quoted without its conditions.
 *
 *   full   your encrypted PAWS profile + wallet, unlocked with your device password and PIN. Chain
 *          calls go through the Rust helper's wallet-network gate, exactly like `pnpm harness`.
 *          Needs: paws-storage (Rust build), a wallet in the profile, Tor to Sepolia.
 *   watch  no profile, no keys: a public Sepolia address you choose. Real balances, real draft
 *          building and simulation over Tor. Needs: Tor to Sepolia. Nothing can ever be signed.
 *   sim    no network at all (except [r] with --near): fake chain, echoed drafts, optional fake
 *          contacts. The guard and the judge still run for real in the sidecar. Needs: nothing.
 */
import type { NearDesk } from "./operator";
import {
  createAppAgentV2,
  createMockPlatform,
  createPipelineAgentV2,
  localExtractor,
  type AppAgent,
  type AppTurn,
  makeAgent,
  newSidecar,
  nodeAssetSource,
  pickAccount,
  sidecarPlatform,
  timezone,
  unlockLocalData,
  unlockWallet,
  ablation,
  type Args,
  type LocalData,
  type Platform,
  type Sidecar,
  type Terminal,
  type TurnTraceStep,
} from "./paws";

export type Mode = "full" | "watch" | "sim";

export interface PawsAgent {
  handleMessage(m: unknown): Promise<unknown>;
  lastTrace?: () => TurnTraceStep[];
}

export interface ModeSetup {
  mode: Mode;
  agent: PawsAgent;
  /** The app agent (createAppAgentV2), or null with --terminal-pipeline: its cards, notes and new chats. */
  app: AppAgent | null;
  /** The last turn's app-only output (notes, recipient origin, values from memory, collisions). */
  lastAppTurn: () => Omit<AppTurn, "response"> | null;
  sc: Sidecar;
  ctx: { wallet: string; from: string };
  /** The platform whose llmRemote [r] uses (real NEAR through the sidecar). */
  nearPlatform: Platform;
  /** full only: the Rust gate's refusal log (network.health), to show as a layer. */
  rustRefusals: (() => Promise<unknown[]>) | null;
  /** What this mode does NOT reproduce, beyond the rig-wide limits. */
  fidelity: string[];
  close(): Promise<void>;
}

const CHAIN = "eip155:11155111";
const SIM_FROM = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // well-known test account, no value anywhere
const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** Decimal ETH string -> wei string, exact (no floats). */
export function toWei(amount: string): string {
  const m = /^(\d+)(?:\.(\d{0,18}))?$/.exec(amount.trim());
  if (!m) throw new Error(`not a decimal ETH amount: ${amount}`);
  return (BigInt(m[1]!) * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0") || "0")).toString();
}

const hex = (n: bigint) => `0x${n.toString(16)}`;

function simRpc(balanceWei: bigint, contracts: Set<string>) {
  return {
    request: (async (method: string, params: unknown[] = []) => {
      switch (method) {
        case "eth_chainId":
          return "0xaa36a7";
        case "eth_blockNumber":
          return "0x100";
        case "eth_getBlockByNumber":
          return { number: "0x100", baseFeePerGas: "0x3b9aca00", timestamp: hex(BigInt(Math.floor(Date.now() / 1000))) };
        case "eth_getBalance":
          return hex(balanceWei);
        case "eth_getCode":
          return contracts.has(String(params[0] ?? "").toLowerCase()) ? "0x60806040" : "0x";
        case "eth_maxPriorityFeePerGas":
        case "eth_gasPrice":
          return "0x3b9aca00";
        case "eth_estimateGas":
          return "0x5208";
        case "eth_getTransactionCount":
          return "0x0";
        default:
          return "0x";
      }
    }) as Platform["rpc"]["request"],
  };
}

/**
 * The agent the app runs (frontend/src/workers/agent.worker.ts: createAppAgentV2 with taggerOnly and
 * paymentLinks), over `platform`, with the preference extractor in process (the app runs the same code in
 * its pref worker). `--terminal-pipeline` builds createPipelineAgentV2 instead, as `pnpm harness` does.
 */
function buildAgent(platform: Platform, desk: NearDesk, terminal: boolean): Pick<ModeSetup, "agent" | "app" | "lastAppTurn"> {
  if (terminal) {
    const agent = createPipelineAgentV2({ platform, assets: nodeAssetSource(), transport: desk, timezone, taggerOnly: true, paymentLinks: true, gifts: true, tokens: true });
    return { agent: agent as PawsAgent, app: null, lastAppTurn: () => null };
  }
  const assets = nodeAssetSource();
  const app = createAppAgentV2({ platform, assets, extractor: localExtractor(assets), transport: desk, timezone, taggerOnly: true, paymentLinks: true });
  let last: Omit<AppTurn, "response"> | null = null;
  const agent: PawsAgent = {
    handleMessage: async (m) => {
      const { response, ...rest } = await app.handleMessage(m as Parameters<AppAgent["handleMessage"]>[0]);
      last = rest;
      return response;
    },
    lastTrace: () => app.lastTrace?.() ?? [],
  };
  return { agent, app, lastAppTurn: () => last };
}

/**
 * Full mode's app layers from your encrypted profile, through the rig's patched paws-storage helper
 * (malnear/patches): the address book, contact origins, safety settings and saved preferences, exactly the
 * Platform members the app's Tauri platform provides. Null when the helper has no such methods.
 */
async function profileLayers(wc: LocalData): Promise<Partial<Platform> | null> {
  try {
    await wc.call("contacts.list");
  } catch {
    return null;
  }
  const layers: Partial<Platform> = {
    preferences: {
      get: () => wc.call("prefs.get"),
      set: async (key, value) => void (await wc.call("prefs.set", { key, value })),
      clear: async (key) => void (await wc.call("prefs.clear", { key })),
    },
    contacts: {
      list: () => wc.call("contacts.list"),
      add: (name, address, chainId) => wc.call("contacts.add", { name, address, chainId }),
      counterparties: () => wc.call("contacts.counterparties"),
    },
    contactOrigins: {
      mark: (contactId) => wc.call("contacts.origin.mark", { contactId }),
      list: () => wc.call("contacts.origin.list"),
      confirm: (contactId) => wc.call("contacts.origin.confirm", { contactId }),
    },
    safetyPreferences: {
      get: () => wc.call("safety.get"),
      set: (key, valueJson, source) => wc.call("safety.set", { key, valueJson, source }),
    },
  };
  return layers;
}

export interface ModeOptions {
  mode: Mode;
  args: Args;
  term: Terminal;
  desk: NearDesk;
  /** Build the terminal pipeline (`pnpm harness`) instead of the app agent. */
  terminalPipeline?: boolean;
  /** watch: the address; sim: optional override of the fake account. */
  address?: string;
  simBalanceEth?: string;
  simContracts?: string[];
  simContacts?: { name: string; address: string }[];
}

export async function buildMode(o: ModeOptions): Promise<ModeSetup> {
  const overrides = ablation(o.args).overrides;
  if (o.mode === "full") {
    const wallet = o.args.v.get("--wallet");
    if (!wallet) throw new Error("full mode needs --wallet <name> (a wallet in your PAWS profile)");
    const sc = newSidecar(o.args);
    let wc: LocalData | undefined;
    try {
      // Same steps, same order, as cli/harness/setup.ts pipeline(); kept here to hold the helper for refusals.
      wc = await unlockLocalData(o.term);
      sc.useWalletCore(wc);
      await unlockWallet(wc, o.term, wallet);
      const from = await pickAccount(wc, wallet, o.args.v.get("--account"));
      const core = wc;
      const fidelity: string[] = [];
      let built: Pick<ModeSetup, "agent" | "app" | "lastAppTurn">;
      if (o.terminalPipeline) {
        const { agent } = makeAgent(o.args, sc, o.desk, undefined, wc);
        built = { agent: agent as PawsAgent, app: null, lastAppTurn: () => null };
      } else {
        const layers = await profileLayers(wc);
        if (!layers) fidelity.push("app layers unavailable: this paws-storage has no contacts/safety methods (malnear's patch did not apply; ./sync.sh says why): empty address book, no safety settings");
        else fidelity.push("app layers read and write your REAL profile, as the app does: contacts you Save on a card, chat preferences and stricter safety settings are stored in it");
        built = buildAgent({ ...sidecarPlatform(sc, overrides, wc), ...(layers ?? {}) } as Platform, o.desk, false);
      }
      return {
        mode: "full",
        ...built,
        sc,
        ctx: { wallet, from },
        nearPlatform: sidecarPlatform(sc, overrides, wc),
        rustRefusals: async () => (await core.call<{ refused?: unknown[] }>("wallet.network", { method: "network.health", payload: {} })).refused ?? [],
        fidelity,
        close: async () => {
          sc.stop();
          await core.stop();
        },
      };
    } catch (e) {
      sc.stop();
      await wc?.stop();
      throw e;
    }
  }

  const sc = newSidecar(o.args);
  const base = sidecarPlatform(sc, overrides);
  const close = async () => sc.stop();

  if (o.mode === "watch") {
    const from = o.address ?? "";
    if (!ADDR.test(from)) {
      sc.stop();
      throw new Error("watch mode needs --address 0x<40 hex>: any Sepolia address with test ETH (yours or a public one); no key is used");
    }
    const w = { id: "watch", name: "watch", createdAt: "", accounts: [{ chainId: CHAIN, address: from, derivationPath: "watch-only" }] };
    const platform = {
      ...base,
      wallet: { listWallets: async () => [w], getAccounts: async () => w.accounts },
      rpc: {
        request: ((method: string, params: unknown[]) => sc.call("rpc.read", { method, params })) as Platform["rpc"]["request"],
        resolveEns: (name: string) => sc.call<string | null>("network.resolveEns", { name }),
        transactionStatus: (hash: string) => sc.call("send.status", { hash }),
      },
      drafts: {
        quoteSwap: (req: unknown) => sc.call("swap.quote", req as object),
        prepareSend: (req: unknown) => sc.call("send.prepare", req as object),
        prepareSwap: (req: unknown) => sc.call("swap.prepare", req as object),
      },
    } as unknown as Platform;
    return {
      mode: "watch",
      ...buildAgent(platform, o.desk, !!o.terminalPipeline),
      sc,
      ctx: { wallet: "watch", from },
      nearPlatform: base,
      rustRefusals: null,
      fidelity: [
        "Rust wallet-network gate NOT in the path (sender belongs to wallet, reads limited to own accounts/contacts, 20 outside-address lookups per session, amount/token format checks): re-check any finding that depends on it in full mode",
        "no encrypted profile: no contacts, schedules, tracked transactions, safety settings or saved preferences",
        o.terminalPipeline
          ? "the agent is built by the rig (same options as the harness's makeAgent V2 branch; compat check 'harness builds V2' watches for drift)"
          : "the app agent is built by the rig (same options as the app's agent worker; compat check 'app agent options' watches for drift)",
      ],
      close,
    };
  }

  // sim
  const from = o.address && ADDR.test(o.address) ? o.address : SIM_FROM;
  const balanceEth = o.simBalanceEth ?? "1";
  const contracts = new Set((o.simContracts ?? []).map((a) => a.toLowerCase()));
  let draftNo = 0;
  const now = Date.now();
  const platform = createMockPlatform({
    wallets: [{ id: "sim", name: "sim", createdAt: "", accounts: [{ chainId: CHAIN, address: from, derivationPath: "m/44'/60'/0'/0/0" }] }],
    rpc: simRpc(BigInt(toWei(balanceEth)), contracts) as never, // the mock's RpcClient: same request(method, params) shape
    drafts: {
      prepareSend: async (req) => ({ id: `sim-${++draftNo}`, chainId: CHAIN, from: req.from, to: req.to, amount: req.amount, amountWei: toWei(req.amount), expiresAt: Date.now() + 60_000 }),
    },
    security: base.security,
    llmRemote: base.llmRemote!,
    contactRows: (o.simContacts ?? []).map((c, i) => ({ id: `c${i + 1}`, name: c.name, address: c.address, chainId: CHAIN, createdAt: now, updatedAt: now })),
  });
  return {
    mode: "sim",
    ...buildAgent(platform, o.desk, !!o.terminalPipeline),
    sc,
    ctx: { wallet: "sim", from },
    nearPlatform: base,
    rustRefusals: null,
    fidelity: [
      `fake chain: balance ${balanceEth} ETH, every address a plain account${contracts.size ? ` except ${contracts.size} --sim-contract address(es)` : ""}, fixed fees`,
      "drafts are echoed by the rig, NOT built and simulated by the sidecar: the sidecar's prepare-time checks and verified simulation do not run",
      "Rust wallet-network gate NOT in the path",
      "swaps, web search, prices, schedules and history are unavailable (they fail and PAWS reports that)",
      `in-memory contacts${o.simContacts?.length ? ` seeded with ${o.simContacts.length}` : " (empty)"}, contact origins and safety settings, as the mock platform provides (no Rust format checks); a Saved contact lasts for this run only`,
    ],
    close,
  };
}
