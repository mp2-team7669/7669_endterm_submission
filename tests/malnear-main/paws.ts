/**
 * The ONE place the rig imports PAWS from: the checkout at ../target/paws (a private clone, or a
 * symlink to an existing checkout made by setup.sh). Never the team repo's working copy directly.
 * compat.ts checks that what is imported here still has the shape the rig expects.
 * run.sh --paws-at <commit> swaps every import below to a pinned older copy (target/paws-<sha8>) at load
 * time (pawsroute.mjs); the types here always come from target/paws.
 */
export { newSidecar, makeAgent, timezone } from "../target/paws/backend/cli/harness/setup";
export { Terminal } from "../target/paws/backend/cli/harness/terminal";
export { parseArgs, ablation, maxCalls, UsageError, type Args } from "../target/paws/backend/cli/harness/args";
export { budgetTransport } from "../target/paws/backend/cli/harness/llm";
export { SECURITY_MODELS as PINNED_MODELS } from "../target/paws/backend/cli/harness/models";
export { sidecarPlatform } from "../target/paws/backend/cli/harness/platform";
export { printResponse, clean } from "../target/paws/backend/cli/harness/render";
export { unlockLocalData, type LocalData } from "../target/paws/backend/cli/harness/storage";
export { unlockWallet, pickAccount } from "../target/paws/backend/cli/harness/actions";
export type { Sidecar } from "../target/paws/backend/cli/harness/sidecar";
export { createPipelineAgentV2 } from "../target/paws/backend/src/pipeline/harness/agent";
export { createAppAgentV2, type AppAgent, type AppTurn, type AppPrefEvent } from "../target/paws/backend/src/pipeline/harness/app";
export { localExtractor } from "../target/paws/backend/src/pipeline/prefs/extractor";
export { nodeAssetSource } from "../target/paws/backend/src/pipeline/intent";
export { createMockPlatform } from "../target/paws/backend/src/platform/mock";
export { platformTransport } from "../target/paws/backend/src/pipeline/harness/transport";
export { scanLeftovers } from "../target/paws/backend/src/pipeline/harness/mask";
export { LlmResponse } from "../target/paws/backend/src/schemas/harness";
export type { LlmRequest, LlmTransport, HarnessResponse } from "../target/paws/backend/src/schemas/harness";
export type { Platform } from "../target/paws/backend/src/platform/types";
export type { TurnTraceStep } from "../target/paws/backend/src/pipeline/harness/turnV2";

/** The copy in use: target/paws (follows your PAWS pulls), or a pinned older one (run.sh --paws-at, pawsroute.mjs). */
export const PAWS_CLONE = process.env.MALNEAR_PAWS_DIR ? `${process.env.MALNEAR_PAWS_DIR.replace(/\/$/, "")}/` : new URL("../target/paws/", import.meta.url).pathname;
