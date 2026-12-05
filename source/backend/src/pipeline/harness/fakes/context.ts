/** A ContextProvider for tests: returns fixed context and records every turn it is told about. */
import type { ContextProvider, ConversationContext, TurnRecord } from "../../../schemas/harness";

export class StaticContextProvider implements ContextProvider {
  readonly recorded: { sessionId: string; turn: TurnRecord }[] = [];

  constructor(private readonly context: ConversationContext = { summary: "", facts: [] }) {}

  async getContext(_sessionId: string): Promise<ConversationContext> {
    return structuredClone(this.context);
  }

  async recordTurn(sessionId: string, turn: TurnRecord): Promise<void> {
    this.recorded.push({ sessionId, turn: structuredClone(turn) });
  }
}
