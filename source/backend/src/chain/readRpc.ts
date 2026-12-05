/**
 * Read-only RPC for the agent, routed through the app instead of fetch().
 *
 *   worker tool -> createPlatformRpcClient -> Platform.rpc.request -> Tauri backend_call("rpc.read")
 *     -> sidecar (server/bridge.ts) -> assertReadMethod -> the RPC node the UI uses (same mode)
 *
 * Why: the webview's CSP blocks fetch() to RPC hosts, and the sidecar already follows the user's
 * RPC mode (SEPOLIA / HELIOS / LOCAL). The allowlist is checked on both sides, so this path can
 * never send or sign a transaction even if a caller asks.
 */
import type { Platform } from "../platform/types";
import { RpcError, type RpcClient } from "./rpc";

/** Exactly the JSON-RPC methods the agent's read tools use. Nothing that sends or signs. */
export const READ_METHODS: ReadonlySet<string> = new Set([
  "eth_blockNumber",
  "eth_call",
  "eth_chainId",
  "eth_estimateGas",
  "eth_getBalance",
  "eth_getBlockByNumber",
  "eth_getCode",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_maxPriorityFeePerGas",
]);

/** Throws unless `method` is a read method. */
export function assertReadMethod(method: unknown): asserts method is string {
  if (typeof method !== "string" || !READ_METHODS.has(method)) {
    throw new Error(`'${String(method).slice(0, 64)}' is not an allowed read method.`);
  }
}

/** An RpcClient on top of Platform.rpc. Failures become RpcError, like chain/rpc.ts produces. */
export function createPlatformRpcClient(rpc: Platform["rpc"]): RpcClient & Pick<Platform["rpc"], "resolveEns"> {
  return {
    ...(rpc.resolveEns ? { resolveEns: rpc.resolveEns.bind(rpc) } : {}),
    async request<T>(method: string, params: unknown[] = []): Promise<T> {
      assertReadMethod(method);
      try {
        return (await rpc.request(method, params)) as T;
      } catch (e) {
        const message = typeof e === "object" && e !== null && "message" in e ? String((e as { message: unknown }).message) : String(e);
        // keep a node's code and revert data: callers read why a call reverted (chain/ens.ts)
        throw e instanceof RpcError ? new RpcError(`RPC request ${method} failed: ${message}`, e.code, e.data) : new RpcError(`RPC request ${method} failed: ${message}`);
      }
    },
  };
}
