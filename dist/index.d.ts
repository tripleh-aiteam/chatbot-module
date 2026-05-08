/**
 * @triple-h/chatbot — public API
 *
 * Reusable voice + text chatbot for multi-agent platforms. Each agent
 * provides an AgentConfig and gets a working assistant — voice capture,
 * natural-language Q&A, action execution, and proactive notifications.
 *
 * Usage:
 *
 *   import { ChatbotOverlay } from "@triple-h/chatbot";
 *   import { vipConfig } from "./chatbot.config";
 *
 *   <ChatbotOverlay config={vipConfig} />
 */
/**
 * Module version — semver. See CHANGELOG.md for the stable API contract.
 * Compare against `GET /chatbot/version` from the backend to verify compat.
 */
export declare const MODULE_VERSION = "1.1.0";
export declare const COMPATIBLE_BACKEND_VERSIONS: string[];
export type { Lang, AgentConfig, AgentIntent, AgentIdentity, AgentTheme, KnowledgeSource, AgentKnowledgeBase, ActionDefinition, WorkflowStep, ProcessStep, ConversationTurn, TalkRequest, TalkResponse, PrivacyConfig, StreamProtocol, StreamingConfig, StreamingTalkCallbacks, SubAgent, SubAgentRouting, } from "./types";
export { ask, askStreaming, transcribe, detectLanguage, pick } from "./engine";
export { ChatbotOverlay } from "./components/ChatbotOverlay";
