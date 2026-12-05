/**
 * Contracts for agent tool calls: what the model asks for, and what a tool gives back.
 * The registry (tools/registry.ts) validates every call against these before anything runs.
 */
import { z } from "zod";

/** A tool request as the model produced it. `args` is checked later, against that tool's own schema. */
export const ToolCall = z.strictObject({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  args: z.unknown(),
});
export type ToolCall = z.infer<typeof ToolCall>;

export const ToolErrorCode = z.enum([
  "INVALID_CALL", // the request itself is malformed (no id, no name, ...)
  "UNKNOWN_TOOL", // no tool with that name is registered
  "INVALID_ARGS", // arguments don't match the tool's schema
  "FAILED", // the tool ran and threw
  "TIMEOUT", // the tool didn't finish in time
]);
export type ToolErrorCode = z.infer<typeof ToolErrorCode>;

/** What goes back to the model. Never throws, never carries credentials or URLs. */
export const ToolResult = z.discriminatedUnion("ok", [
  z.strictObject({
    callId: z.string(),
    tool: z.string(),
    ok: z.literal(true),
    /** Plain JSON: bigints become decimal strings. */
    data: z.unknown(),
    observedAt: z.number().int(),
  }),
  z.strictObject({
    callId: z.string(),
    tool: z.string(),
    ok: z.literal(false),
    error: z.strictObject({ code: ToolErrorCode, message: z.string().max(300) }),
    observedAt: z.number().int(),
  }),
]);
export type ToolResult = z.infer<typeof ToolResult>;

/** How a tool is described to the model: name, purpose, JSON Schema of its arguments. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
