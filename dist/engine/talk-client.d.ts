/**
 * Talk client — sends natural-language queries to the agent's /chatbot/talk
 * endpoint and returns the assistant's reply.
 *
 * The backend is responsible for:
 *   1. LLM-based intent classification using the agent's intent list
 *   2. Knowledge lookup (calling the agent's data endpoints)
 *   3. Natural-language reply generation
 *
 * The frontend just forwards the query + language + agent identifier.
 */
import type { AgentConfig, ConversationTurn, TalkRequest, TalkResponse } from "../types";
export declare function ask(config: AgentConfig, query: string, language?: TalkRequest["language"], options?: {
    history?: ConversationTurn[];
    currentPath?: string;
}): Promise<TalkResponse>;
/**
 * Send a recorded audio blob for transcription. Backend returns text.
 * Used by both push-to-talk and wake-word VAD paths.
 */
export declare function transcribe(config: AgentConfig, audioBlob: Blob): Promise<{
    transcript: string;
    language: string;
}>;
