/** Every write intent: the RPC answers and is on Sepolia. */
import { CHAINS, SEPOLIA } from "../../../chain/config";
import { issue } from "./facts";
import type { Check } from "./types";

const SEPOLIA_ID = CHAINS[SEPOLIA]!.numericId;

export const networkCheck: Check = {
  name: "network",
  run({ chain }) {
    if (!chain.rpc.reachable) {
      return { hard: [issue("network.unreachable", "I can't reach the Ethereum network right now. Your funds are safe; try again in a minute.")] };
    }
    if (chain.rpc.chainId !== null && chain.rpc.chainId !== SEPOLIA_ID) {
      return {
        hard: [issue("network.wrong_chain", `Your network connection is on chain ${chain.rpc.chainId}, not Sepolia (${SEPOLIA_ID}). Switch back to Sepolia first.`)],
      };
    }
    return {};
  },
};
