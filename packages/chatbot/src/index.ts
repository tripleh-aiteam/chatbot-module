/**
 * @triple-h/chatbot — public API (2.x)
 *
 * Entry points:
 *   "@triple-h/chatbot"          everything below (React is needed only if you render the components)
 *   "@triple-h/chatbot/client"   headless client + v2 protocol, no React, runs in browsers and Node 20+
 *   "@triple-h/chatbot/protocol" wire types, SSE parser, action sanitizer
 *   "@triple-h/chatbot/react"    ChatPanel, ChatWidget, useChat (v2)
 *   "@triple-h/chatbot/types", "@triple-h/chatbot/engine"   legacy 1.x surface (kept for compatibility)
 *   "@triple-h/chatbot/embed.js" universal <script> embed (React bundled), file dist/embed/chatbot-embed.js
 *
 * v2 quick start:
 *   import { ChatWidget } from "@triple-h/chatbot/react";
 *   <ChatWidget baseUrl="http://127.0.0.1:4311" projectId="example-workspace" />
 *
 * Legacy 1.x (same props; generated-code "script" actions removed in 2.0.0):
 *   import { ChatbotOverlay } from "@triple-h/chatbot";
 *   <ChatbotOverlay config={agentConfig} />
 */

export const MODULE_VERSION = "2.8.0";
/** v2 protocol backends, plus legacy 1.x `/chatbot/*` backends through ChatbotOverlay. */
export const COMPATIBLE_BACKEND_VERSIONS = ["2.x", "1.x (legacy ChatbotOverlay only)"];

// ---- v2 -------------------------------------------------------------------
export { ChatClient, ChatbotError, type ChatClientOptions, type StreamHandlers, type StreamResult } from "./client/index.js";
export {
  PROTOCOL_VERSION,
  USER_HEADER,
  SSEParser,
  formatSSE,
  sanitizeAction,
  type AttachmentRef,
  type ChatAction,
  type ChatRequest,
  type ChatResponse,
  type Citation,
  type Conversation,
  type ErrorBody,
  type HealthResponse,
  type Language,
  type Message,
  type PersistenceInfo,
  type ProjectInfo,
  type Role,
  type StreamEvent,
  type StreamEventName,
} from "./protocol/index.js";
export { ChatPanel, ChatWidget, useChat } from "./react/index.js";
export type { ChatPanelProps, ChatTheme, ChatTurn, ChatWidgetProps, CommandHandlers, UseChat, UseChatOptions } from "./react/index.js";

// ---- legacy 1.x -----------------------------------------------------------
export type {
  Lang,
  AgentConfig,
  AgentIntent,
  AgentIdentity,
  AgentTheme,
  KnowledgeSource,
  AgentKnowledgeBase,
  ActionDefinition,
  WorkflowStep,
  ProcessStep,
  ConversationTurn,
  TalkRequest,
  TalkResponse,
  PrivacyConfig,
  StreamProtocol,
  StreamingConfig,
  StreamingTalkCallbacks,
  SubAgent,
  SubAgentRouting,
} from "./types";
export { ask, askStreaming, transcribe, detectLanguage, pick } from "./engine";
export { ChatbotOverlay } from "./components/ChatbotOverlay";
