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
 *
 * v1.1.0 adds `askStreaming()` for token-by-token rendering. The single-shot
 * `ask()` continues to work unchanged for v1.0 configs.
 */
import type { AgentConfig, ConversationTurn, StreamingTalkCallbacks, TalkRequest, TalkResponse } from "../types";
export declare function ask(config: AgentConfig, query: string, language?: TalkRequest["language"], options?: {
    history?: ConversationTurn[];
    currentPath?: string;
    targetAgentId?: string;
}): Promise<TalkResponse>;
/**
 * @experimental — added in v1.1.0
 * Stream a TALK response token-by-token. Use when `config.streaming` is set.
 *
 * Three protocols supported (config.streaming.protocol):
 *
 *   - "openai-stream" (default) — OpenAI-compatible SSE.
 *       Reads `data: {"choices":[{"delta":{"content":"..."}}]}` lines.
 *       Stream ends with `data: [DONE]`.
 *
 *   - "sse" — generic SSE. Treats each `data:` line's payload as raw text
 *       and appends it to the running reply. End-of-stream is reader EOF.
 *
 *   - "json" — fully custom. Caller MUST supply `streaming.tokenExtractor`
 *       which receives each line (after `data:` strip if present) and returns
 *       `{delta?, intent?, done?}`.
 *
 * On stream end, `onComplete` fires with the post-stream metadata. The reply
 * text was already streamed via `onToken` — `final.reply` is the full
 * concatenated text for convenience (TTS, history persistence).
 *
 * Pass an `AbortSignal` to cancel mid-stream (e.g. user clicks Stop).
 */
export declare function askStreaming(config: AgentConfig, query: string, language: TalkRequest["language"], callbacks: StreamingTalkCallbacks, options?: {
    history?: ConversationTurn[];
    currentPath?: string;
    targetAgentId?: string;
    signal?: AbortSignal;
}): Promise<void>;
/**
 * Send a recorded audio blob for transcription. Backend returns text.
 * Used by both push-to-talk and wake-word VAD paths.
 */
export declare function transcribe(config: AgentConfig, audioBlob: Blob): Promise<{
    transcript: string;
    language: string;
}>;
