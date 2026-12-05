// @pipeline mcp
/**
 * Fixed tool catalog + dispatcher for the agent.
 *
 *   dispatch(call)
 *     1. the call itself is well-formed ............ INVALID_CALL
 *     2. the tool exists in this registry .......... UNKNOWN_TOOL
 *     3. args match the tool's strict schema ....... INVALID_ARGS
 *     4. run it, with a time limit ................. FAILED / TIMEOUT
 *     5. turn the result into plain JSON (bigint -> string)
 *
 * Steps 1-3 happen before the tool runs, so a bad call never reaches the RPC.
 * It never throws: every outcome is a ToolResult the model can read.
 * Only tools passed to createToolRegistry exist; the model cannot add or reach anything else.
 */
import { z } from "zod";
import { ToolCall, type ToolErrorCode, type ToolResult, type ToolSpec } from "../schemas/tools";

export interface ToolDefinition<A extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  /** Use z.strictObject so unknown fields are rejected. */
  args: A;
  run(args: z.infer<A>): Promise<unknown>;
}

/** Keeps the args type of one tool while building the list. */
export function defineTool<A extends z.ZodType>(tool: ToolDefinition<A>): ToolDefinition {
  return tool as unknown as ToolDefinition;
}

export interface ToolRegistry {
  specs(): ToolSpec[];
  dispatch(call: unknown): Promise<ToolResult>;
}

export const DEFAULT_TOOL_TIMEOUT_MS = 20_000;
const MAX_MESSAGE = 300;

export function createToolRegistry(
  tools: ToolDefinition[],
  opts: { timeoutMs?: number; now?: () => number } = {},
): ToolRegistry {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const byName = new Map<string, ToolDefinition>();
  for (const t of tools) {
    if (byName.has(t.name)) throw new Error(`duplicate tool name: ${t.name}`);
    byName.set(t.name, t);
  }

  const fail = (callId: string, tool: string, code: ToolErrorCode, message: string): ToolResult => ({
    callId,
    tool,
    ok: false,
    error: { code, message: cleanMessage(message) },
    observedAt: now(),
  });

  return {
    specs() {
      return [...byName.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: z.toJSONSchema(t.args) as Record<string, unknown>,
      }));
    },

    async dispatch(raw) {
      const call = ToolCall.safeParse(raw);
      if (!call.success) return fail("invalid", "invalid", "INVALID_CALL", issuesText(call.error));
      const { id, name } = call.data;

      const tool = byName.get(name); // a Map, so "__proto__" / "constructor" are just unknown names
      if (!tool) return fail(id, name, "UNKNOWN_TOOL", `No tool named '${name}'.`);

      const args = tool.args.safeParse(call.data.args);
      if (!args.success) return fail(id, name, "INVALID_ARGS", issuesText(args.error));

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ToolTimeout()), timeoutMs);
        });
        const data = await Promise.race([tool.run(args.data), timeout]);
        return { callId: id, tool: name, ok: true, data: toPlainJson(data), observedAt: now() };
      } catch (e) {
        // The underlying request may still finish in the background; its result is ignored.
        if (e instanceof ToolTimeout) return fail(id, name, "TIMEOUT", `Tool did not finish within ${timeoutMs} ms.`);
        return fail(id, name, "FAILED", e instanceof Error ? e.message : String(e));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * The same registry with some tools hidden for one turn: the model is not shown them, and a call
 * to one gets UNKNOWN_TOOL, exactly as if it didn't exist.
 */
export function hideTools(registry: ToolRegistry, names: readonly string[], now: () => number = Date.now): ToolRegistry {
  const hidden = new Set(names);
  if (!hidden.size) return registry;
  return {
    specs: () => registry.specs().filter((s) => !hidden.has(s.name)),
    async dispatch(raw) {
      const call = ToolCall.safeParse(raw);
      if (call.success && hidden.has(call.data.name)) {
        const { id, name } = call.data;
        return { callId: id, tool: name, ok: false, error: { code: "UNKNOWN_TOOL", message: cleanMessage(`No tool named '${name}'.`) }, observedAt: now() };
      }
      return registry.dispatch(raw);
    },
  };
}

class ToolTimeout extends Error {}

/** "path: message" per issue. Zod messages describe types, not the values the model sent. */
function issuesText(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(args)"}: ${i.message}`).join("; ");
}

/** One line, no URLs (an RPC URL can carry an API key), capped in length. Also used by the agent loop. */
export function cleanMessage(message: string): string {
  const oneLine = (message.split("\n")[0] ?? "").replace(/\b(?:https?|wss?):\/\/\S+/gi, "[url]");
  return oneLine.length > MAX_MESSAGE ? `${oneLine.slice(0, MAX_MESSAGE - 1)}…` : oneLine;
}

/** JSON round-trip: bigint -> decimal string, drops functions/undefined, so only plain data reaches the model. */
function toPlainJson(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}
