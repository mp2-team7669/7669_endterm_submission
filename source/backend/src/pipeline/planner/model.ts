// @pipeline model
/**
 * The one thing the agent needs from a language model, independent of provider.
 *
 * A real adapter (hosted API or local model, chosen later) translates these messages and tool specs
 * into its own format and its answer back into a ModelReply. Tests use a scripted fake.
 * The adapter owns any system prompt; it must present tool results as data, never as instructions.
 */
import { z } from "zod";
import { ToolCall, type ToolResult, type ToolSpec } from "../../schemas/tools";
import { ActionProposal } from "../orchestrator/decider";

export type ChatMessage =
  | { role: "user"; content: string }
  /** The model asked for tools (content may be empty). */
  | { role: "assistant"; content: string; toolCalls: ToolCall[] }
  /** One tool result, linked to the call by callId. */
  | { role: "tool"; callId: string; result: ToolResult };

/**
 * What the model returns each round. Checked by the loop: an adapter can be wrong too.
 * "proposal" ends the turn with a send or swap for the decider's policy check; nothing is prepared
 * or signed by the model itself.
 */
export const ModelReply = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("final"), text: z.string().max(20_000) }),
  z.strictObject({ type: z.literal("proposal"), text: z.string().max(20_000).optional(), proposal: ActionProposal }),
  z.strictObject({ type: z.literal("tool_calls"), text: z.string().max(20_000).optional(), calls: z.array(ToolCall).min(1).max(16) }),
]);
export type ModelReply = z.infer<typeof ModelReply>;

export interface ModelClient {
  next(messages: readonly ChatMessage[], tools: readonly ToolSpec[]): Promise<ModelReply>;
}
