import type { Citation, Language } from "@triple-h/chatbot/protocol";
import type { Principal } from "../auth/types.js";
import type { ProjectConfig } from "../projects.js";

export interface PromptMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ProviderInput {
  project: ProjectConfig;
  conversationId: string;
  /** The verified subject (same as principal.subject). */
  userId: string;
  /** The verified caller. Adapters use it to mint upstream assertions; never read identity from anywhere else. */
  principal: Principal;
  /** The user's message as typed. */
  query: string;
  language: Language;
  /** Full prompt: system prompt (with retrieved context) + recent history + the user message. */
  messages: PromptMessage[];
  /** Recent history only (without system prompt and current message), for adapters that build their own prompt. */
  history: PromptMessage[];
  citations: Citation[];
  context?: Record<string, unknown>;
  /** Most tokens the answer may use (2.7; adapters that support it pass it on). */
  maxOutputTokens?: number;
  /**
   * What this call carries besides the typed message (2.7). A remote fallback is skipped for calls with retrieved
   * knowledge or attachments unless the project allows it (providerPolicy.remoteFallbackWithContext).
   */
  carries?: { evidence: boolean; attachments: boolean };
}

export type ProviderChunk =
  | { type: "text"; delta: string }
  /** An action proposed by the backend. It is sanitized (sanitizeAction) before it reaches a browser. */
  | { type: "action"; action: unknown }
  | { type: "usage"; inputTokens?: number; outputTokens?: number }
  /** Which configured provider is answering (2.7): sent by the provider chain before the first text. */
  | { type: "route"; provider: string; model?: string; index: number; fallback: boolean; skipped: { index: number; reason: string }[] }
  | { type: "finish"; reason: "stop" | "length" };

export interface ChatProvider {
  readonly kind: string;
  readonly model?: string;
  stream(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderChunk>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
