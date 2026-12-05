/**
 * Part C: turn a proposal the decider cleared (prepare_tx_now) into a draft for the user to approve.
 *
 *   1. ask the sidecar to prepare it (send.prepare / swap.prepare) ...... error -> ask_user with the reason
 *   2. check the draft is exactly what the decider approved ............. any difference -> block
 *   3. a swap whose simulation failed .................................... ask_user
 *
 * Nothing here signs or broadcasts: Platform.drafts has no such method. The wallet and paying account
 * come from the UI (AgentContext), never from the model.
 *
 * Limit: a swap's output recipient is inside calldata the sidecar builds from `from`; it is not decoded here.
 */
import { parseEther } from "viem";
import type { Platform, SendDraft, SwapDraft } from "../../platform/types";
import { getToken, NATIVE_ETH } from "../../swap/aggregator";
import { cleanMessage } from "../../tools/registry";
import type { ActionProposal } from "./decider";

/** The wallet and account selected in the UI. The model never picks who pays. */
export interface AgentContext {
  wallet: string;
  from: string;
}

export type AgentDraft = { kind: "send"; preview: SendDraft } | { kind: "swap"; preview: SwapDraft };

export type DraftOutcome =
  | { ok: true; draft: AgentDraft }
  | { ok: false; action: "block" | "ask_user"; rule: string; reason: string };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function prepareDraft(drafts: Platform["drafts"], p: ActionProposal, ctx: AgentContext): Promise<DraftOutcome> {
  let draft: AgentDraft;
  try {
    draft =
      p.kind === "transfer"
        ? { kind: "send", preview: await drafts.prepareSend({ wallet: ctx.wallet, from: ctx.from, to: p.transfer.to, amount: p.transfer.value }) }
        : {
            kind: "swap",
            preview: await drafts.prepareSwap({
              wallet: ctx.wallet,
              from: ctx.from,
              tokenIn: p.swap.tokenIn,
              tokenOut: p.swap.tokenOut,
              amountIn: p.swap.amountIn,
              slippageBps: p.swap.slippageBps,
            }),
          };
  } catch (e) {
    // wallet locked, paused, over the USD cap, router not allowlisted, simulation threw, sidecar down
    return {
      ok: false,
      action: "ask_user",
      rule: "draft.prepare_failed",
      reason: cleanMessage(`Could not prepare it: ${e instanceof Error ? e.message : String(e)}`),
    };
  }

  const bad = draftMismatches(p, ctx, draft);
  if (bad.length) {
    return { ok: false, action: "block", rule: "draft.mismatch", reason: `The prepared draft does not match the proposal (${bad.join(", ")}).` };
  }
  if (draft.kind === "swap" && !draft.preview.simulated) {
    return {
      ok: false,
      action: "ask_user",
      rule: "draft.simulation_failed",
      reason: cleanMessage(`The swap simulation failed: ${draft.preview.simulationError ?? "unknown error"}`),
    };
  }
  return { ok: true, draft };
}

/** Fields where the draft differs from what the decider approved. Empty = match. Never throws. */
export function draftMismatches(p: ActionProposal, ctx: AgentContext, d: AgentDraft): string[] {
  const bad: string[] = [];
  const eq = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && same(a, b);
  if (!d.preview || typeof d.preview !== "object") return ["draft"]; // the sidecar returned nothing usable
  if (!eq(d.preview.from, ctx.from)) bad.push("from");
  if (p.kind === "transfer" && d.kind === "send") {
    if (!eq(d.preview.to, p.transfer.to)) bad.push("to");
    if (d.preview.amountWei !== weiOf(p.transfer.value)) bad.push("amount");
    if (d.preview.chainId !== `eip155:${p.transfer.chainId}`) bad.push("chain");
  } else if (p.kind === "swap" && d.kind === "swap") {
    const q = d.preview.quote;
    const out = getToken(p.swap.tokenOut);
    if (!eq(q?.tokenIn?.address, NATIVE_ETH)) bad.push("tokenIn");
    if (!out || !eq(q?.tokenOut?.address, out.address)) bad.push("tokenOut");
    const wei = weiOf(p.swap.amountIn);
    if (wei === null || q?.amountInRaw !== wei || d.preview.swap?.value !== wei) bad.push("amount");
    if (q?.slippageBps !== p.swap.slippageBps) bad.push("slippage");
    if (d.preview.needsApproval !== false) bad.push("approval"); // ETH in never needs an ERC-20 approve
  } else {
    bad.push("kind");
  }
  return bad;
}

function weiOf(eth: string): string | null {
  try {
    return parseEther(eth).toString();
  } catch {
    return null;
  }
}
