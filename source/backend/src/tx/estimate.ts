/**
 * Gas-estimate ENDPOINT: one function anyone can call (AI agent tool, UI screen, other backend code)
 * to find out what a transaction of any supported type would cost, without knowing how it's built.
 *
 *   estimateGas(deps, request)
 *     1. validate the request (zod, strict) ............................ INVALID_INPUT
 *     2. pick the chain, check the RPC really is on that chain .......... UNSUPPORTED / RPC_ERROR
 *     3. resolve the account (wallet name -> address) ................... INVALID_INPUT
 *     4. convert human amounts using each token's decimals .............. INVALID_INPUT
 *     5. pre-checks: token balance, ETH for the amount being sent ....... INSUFFICIENT_TOKEN / _ETH
 *     6. build the transaction(s); a swap whose token isn't approved yet
 *        becomes two steps: approve (estimated) + swap (approximate)
 *     7. estimate each step's fee (tx/fee.ts) ........................... WOULD_FAIL
 *     8. add up totals, format for display, collect warnings
 *
 * It never throws for expected problems: it returns { ok: false, code, message } so callers can
 * react to the code. This is a function export, not a network API (the backend has no server).
 * Nothing is signed or sent. Re-estimate right before signing: fees change every block.
 */
import type { Platform } from "../platform/types";
import { resolveAddress } from "../chain/account";
import { getTokenBalances, getEthBalance } from "../chain/balances";
import { DEFAULT_CHAIN_ID, getChain, type ChainConfig } from "../chain/config";
import { fromQuantity, isAddress, normalizeAddress } from "../chain/encoding";
import { createRpcClient, RpcError, type RpcClient } from "../chain/rpc";
import type { TxRequest } from "../chain/types";
import { buildTx, needsApproval, type TxAction } from "./build";
import { APPROX_SWAP_GAS, estimateFee, type FeeSpeed } from "./fee";
import { EstimateRequest, type EstimateErrorCode, type EstimateResult, type EstimateStep } from "./schemas";
import { ETH_DECIMALS, formatEthDisplay, getTokenDecimals, parseUnits } from "./units";

export interface EstimateDeps {
  /**
   * Returns the RPC client for a chain. Defaults to the chain's configured URL.
   * TODO(rpc-owner): default should come from the user's RPC settings.
   */
  getRpc?: (chain: ChainConfig) => RpcClient;
  /** Needed only when `account` is a wallet name/id instead of an address. */
  platform?: Pick<Platform, "wallet">;
}

/** An expected failure carried to the top as a result, not an exception. */
class EstimateFailure extends Error {
  constructor(
    readonly code: EstimateErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Shorthand for a failure result. */
function fail(code: EstimateErrorCode, message: string, issues?: string[]): EstimateResult {
  return { ok: false, code, message, ...(issues ? { issues } : {}) };
}

/** A step to estimate: label + unsigned tx (+ fixed gas units if it can't be estimated yet). */
interface PlannedStep {
  label: EstimateStep["label"];
  tx: TxRequest;
  approximateGas?: bigint;
}

/** Converts a human amount, turning conversion errors into INVALID_INPUT. */
function toUnits(amount: string, decimals: number, what: string): bigint {
  try {
    return parseUnits(amount, decimals);
  } catch (e) {
    throw new EstimateFailure("INVALID_INPUT", `${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** A token's decimals, turning "not a token" into INVALID_INPUT (RPC failures stay RPC_ERROR). */
async function decimalsOf(rpc: RpcClient, chain: ChainConfig, token: string): Promise<number> {
  try {
    return await getTokenDecimals(rpc, chain, token);
  } catch (e) {
    if (e instanceof RpcError) throw e;
    throw new EstimateFailure("INVALID_INPUT", e instanceof Error ? e.message : String(e));
  }
}

/** Throws INSUFFICIENT_TOKEN when the account holds less than `amount` of `token`. */
async function requireTokenBalance(rpc: RpcClient, chain: ChainConfig, account: string, token: string, amount: bigint) {
  const balance = (await getTokenBalances({ rpc, chain }, account, [token])).get(normalizeAddress(token));
  if (balance === null || balance === undefined) throw new EstimateFailure("INVALID_INPUT", "That token address is not a readable ERC-20 token.");
  if (balance < amount) throw new EstimateFailure("INSUFFICIENT_TOKEN", "Token balance is lower than the amount.");
}

/** Turns the validated request into the step(s) to estimate, running the pre-checks on the way. */
async function planSteps(
  rpc: RpcClient,
  chain: ChainConfig,
  from: string,
  action: EstimateRequest["action"],
): Promise<PlannedStep[]> {
  const build = (a: TxAction) => {
    try {
      return buildTx(chain, a);
    } catch (e) {
      throw new EstimateFailure("INVALID_INPUT", e instanceof Error ? e.message : String(e));
    }
  };

  switch (action.type) {
    case "send_eth":
      return [{ label: "send", tx: build({ type: "send_eth", from, to: action.to, amount: toUnits(action.amount, ETH_DECIMALS, "amount") }) }];

    case "wrap_eth":
      return [{ label: "wrap", tx: build({ type: "wrap_eth", from, amount: toUnits(action.amount, ETH_DECIMALS, "amount") }) }];

    case "send_token": {
      const amount = toUnits(action.amount, await decimalsOf(rpc, chain, action.token), "amount");
      await requireTokenBalance(rpc, chain, from, action.token, amount);
      return [{ label: "send", tx: build({ type: "send_token", from, token: action.token, to: action.to, amount }) }];
    }

    case "approve": {
      const amount = toUnits(action.amount, await decimalsOf(rpc, chain, action.token), "amount");
      return [{ label: "approve", tx: build({ type: "approve", from, token: action.token, spender: action.spender, amount }) }];
    }

    case "swap": {
      const amountIn = toUnits(action.amountIn, action.payWithEth ? ETH_DECIMALS : await decimalsOf(rpc, chain, action.tokenIn), "amountIn");
      const minAmountOut = toUnits(action.minAmountOut, await decimalsOf(rpc, chain, action.tokenOut), "minAmountOut");
      const swapTx = build({ type: "swap", from, tokenIn: action.tokenIn, tokenOut: action.tokenOut, amountIn, minAmountOut, fee: action.fee, payWithEth: action.payWithEth });
      if (action.payWithEth) return [{ label: "swap", tx: swapTx }]; // ETH needs no approval

      await requireTokenBalance(rpc, chain, from, action.tokenIn, amountIn);
      const { needed } = await needsApproval(rpc, action.tokenIn, from, chain.swapRouter, amountIn);
      if (!needed) return [{ label: "swap", tx: swapTx }];
      // The swap can't be estimated until the approval is mined (the node would see it fail).
      return [
        { label: "approve", tx: build({ type: "approve", from, token: action.tokenIn, spender: chain.swapRouter, amount: amountIn }) },
        { label: "swap", tx: swapTx, approximateGas: APPROX_SWAP_GAS },
      ];
    }

    case "speed_up":
    case "cancel":
      // TODO(speed-up): see tx/build.ts TxAction.
      throw new EstimateFailure("UNSUPPORTED", `'${action.type}' is not supported yet.`);
  }
}

/**
 * The endpoint. `request` is `unknown` on purpose: it is validated here, so it can come straight
 * from the AI model or a UI form. Returns EstimateResult (see tx/schemas.ts); never throws for
 * expected problems.
 */
export async function estimateGas(deps: EstimateDeps, request: unknown): Promise<EstimateResult> {
  // 1. Validate
  const parsed = EstimateRequest.safeParse(request);
  if (!parsed.success) {
    return fail("INVALID_INPUT", "The estimate request is not valid.", parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`));
  }
  const req = parsed.data;
  const speed: FeeSpeed = req.speed ?? "normal";

  try {
    // 2. Chain + RPC sanity check
    let chain: ChainConfig;
    try {
      chain = getChain(req.chainId ?? DEFAULT_CHAIN_ID);
    } catch (e) {
      return fail("UNSUPPORTED", e instanceof Error ? e.message : String(e));
    }
    const rpc = (deps.getRpc ?? ((c: ChainConfig) => createRpcClient(c.rpcUrl)))(chain);
    const rpcChainId = fromQuantity(await rpc.request<string>("eth_chainId"));
    if (rpcChainId !== BigInt(chain.numericId)) return fail("RPC_ERROR", `The RPC is on chain ${rpcChainId}, not ${chain.name}.`);

    // 3. Account
    let from: string;
    if (isAddress(req.account)) from = normalizeAddress(req.account);
    else if (!deps.platform) return fail("INVALID_INPUT", "account must be an address (no wallet lookup available here).");
    else {
      try {
        from = await resolveAddress(deps.platform, req.account, chain.chainId);
      } catch (e) {
        return fail("INVALID_INPUT", e instanceof Error ? e.message : String(e));
      }
    }

    // 4-6. Amounts, pre-checks, steps
    const planned = await planSteps(rpc, chain, from, req.action);
    const ethSent = planned.reduce((sum, s) => sum + BigInt(s.tx.value), 0n);
    const ethBalance = await getEthBalance(rpc, from);
    if (ethBalance < ethSent) return fail("INSUFFICIENT_ETH", "ETH balance is lower than the amount being sent (before fees).");

    // 7. Fees
    const steps: EstimateStep[] = [];
    for (const p of planned) {
      const r = await estimateFee(rpc, p.tx, speed, p.approximateGas !== undefined ? { gasUnitsOverride: p.approximateGas } : {});
      if (!r.ok) return fail("WOULD_FAIL", r.reason);
      steps.push({ label: p.label, tx: p.tx, fee: r.estimate, approximate: p.approximateGas !== undefined });
    }

    // 8. Totals + warnings
    const expectedFee = steps.reduce((s, x) => s + BigInt(x.fee.expectedFee), 0n);
    const maxFee = steps.reduce((s, x) => s + BigInt(x.fee.maxFee), 0n);
    const maxTotalCost = maxFee + ethSent;
    const warnings = [...new Set(steps.flatMap((s) => s.fee.warnings))].filter((w) => !w.startsWith("not enough ETH"));
    if (ethBalance < maxTotalCost) warnings.push("not enough ETH for the amount plus the maximum gas fee of all steps");
    if (steps.length > 1) warnings.push("needs an approval transaction first; re-estimate the swap after it is mined");

    return {
      ok: true,
      chainId: chain.chainId,
      account: from,
      speed,
      steps,
      total: { expectedFee: expectedFee.toString(), maxFee: maxFee.toString(), maxTotalCost: maxTotalCost.toString() },
      display: {
        expectedFee: formatEthDisplay(expectedFee),
        maxFee: formatEthDisplay(maxFee),
        maxTotalCost: formatEthDisplay(maxTotalCost),
      },
      blockNumber: steps[steps.length - 1]!.fee.blockNumber,
      warnings,
    };
  } catch (e) {
    if (e instanceof EstimateFailure) return fail(e.code, e.message);
    if (e instanceof RpcError) return fail("RPC_ERROR", e.message);
    return fail("RPC_ERROR", `Unexpected error while estimating: ${e instanceof Error ? e.message : String(e)}`);
  }
}
