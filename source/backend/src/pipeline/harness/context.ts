/**
 * Conversation context for the prompt (docs/tasks/harness-pipeline.md WP8).
 *
 * PLACEHOLDER(context-extractor): a teammate is building a local context/preferences model. Until
 * their PR lands, the context is empty and conversation state is only the pending request (WP6).
 * Whatever the real provider returns is run through Prompt Guard (prompt_guard_context) and toLlm()
 * before it enters a prompt.
 */
import type { ContextProvider, ConversationContext, TurnRecord } from "../../schemas/harness";

export class NullContextProvider implements ContextProvider {
  async getContext(_sessionId: string): Promise<ConversationContext> {
    return { summary: "", facts: [] };
  }

  async recordTurn(_sessionId: string, _turn: TurnRecord): Promise<void> {
    // nothing is kept
  }
}
