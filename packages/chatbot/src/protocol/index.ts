/**
 * @triple-h/chatbot/protocol — the v2 wire contract shared by the browser client and every backend.
 *
 * Framework-independent and dependency-free: safe to import in browsers, Node, and the reference server.
 * Nothing here may reference server credentials or server-only modules.
 *
 * Endpoints (all relative to a backend's base URL):
 *   GET  /v1/health
 *   GET  /v1/projects/:projectId
 *   GET  /v1/projects/:projectId/conversations
 *   POST /v1/projects/:projectId/conversations
 *   GET  /v1/projects/:projectId/conversations/:conversationId/messages
 *   POST /v1/projects/:projectId/chat            -> ChatResponse (single shot)
 *   POST /v1/projects/:projectId/chat/stream     -> text/event-stream of StreamEvent
 *   POST /v1/projects/:projectId/attachments     -> AttachmentRef (multipart, field "file")
 *   POST /v1/projects/:projectId/documents       -> { documentId, chunks } (RAG ingest, when enabled)
 *   POST /v1/projects/:projectId/search          -> { results: Citation[] }
 */

export const PROTOCOL_VERSION = "2" as const;

/** Header carrying the host application's user id. Identification only — see docs/SECURITY.md. */
export const USER_HEADER = "x-chatbot-user";

export type Language = "en" | "ko";

/** Public, non-secret description of a project, safe to send to browsers. */
export interface ProjectInfo {
  id: string;
  name: string;
  description?: string;
  greeting?: Partial<Record<Language, string>>;
  suggestions?: string[];
  features: {
    streaming: boolean;
    rag: boolean;
    attachments: boolean;
    persistence: PersistenceInfo;
  };
  provider: { kind: string; model?: string };
}

export interface PersistenceInfo {
  /** "postgres" is durable. "memory" is a demo mode: everything is lost when the server stops. */
  mode: "postgres" | "memory";
  durable: boolean;
}

export interface HealthResponse {
  status: "ok" | "degraded";
  version: string;
  protocol: typeof PROTOCOL_VERSION;
  persistence: PersistenceInfo;
  projects: string[];
}

export interface Conversation {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export type Role = "user" | "assistant" | "system";

export interface Message {
  id: string;
  conversationId: string;
  role: Role;
  content: string;
  citations?: Citation[];
  attachments?: AttachmentRef[];
  createdAt: string;
  status?: "complete" | "interrupted" | "error";
}

export interface Citation {
  /** 1-based marker used in the answer text as [n] */
  index: number;
  sourceId: string;
  title: string;
  snippet: string;
  url?: string;
  score?: number;
}

export interface AttachmentRef {
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  /** True when the server extracted text from the file and can use it as context. */
  textExtracted?: boolean;
}

/**
 * Actions an answer may ask the host UI to perform. Deliberately small and declarative.
 * There is NO action that executes generated code. Hosts decide what each action does.
 */
export type ChatAction =
  | { type: "navigate"; to: string; external?: boolean; label?: string }
  | { type: "ui_command"; command: string; params?: Record<string, unknown>; label?: string }
  | { type: "suggest_replies"; replies: string[] };

export interface ChatRequest {
  /** Omit to start a new conversation; the server returns its id in the `start` event. */
  conversationId?: string;
  message: string;
  attachmentIds?: string[];
  language?: Language | "auto";
  /** Non-sensitive page context the host chooses to share (for example the current path). */
  context?: { path?: string; locale?: string; [key: string]: unknown };
  /** Ask the backend to search the project's knowledge (default: project setting). */
  useKnowledge?: boolean;
}

export interface ChatResponse {
  conversationId: string;
  message: Message;
  actions?: ChatAction[];
}

export interface ErrorBody {
  error: { code: string; message: string; retryable?: boolean };
}

/** Server-Sent Event payloads, in the order they normally arrive: start, citations?, token*, action*, done | error. */
export type StreamEvent =
  | { event: "start"; data: { conversationId: string; userMessageId: string; messageId: string; provider: string; model?: string } }
  | { event: "citations"; data: { citations: Citation[] } }
  | { event: "token"; data: { delta: string } }
  | { event: "action"; data: { action: ChatAction } }
  | { event: "done"; data: { messageId: string; finishReason: "stop" | "length" | "cancelled"; usage?: { inputTokens?: number; outputTokens?: number } } }
  | { event: "error"; data: { code: string; message: string; retryable?: boolean } };

export type StreamEventName = StreamEvent["event"];

const SAFE_UI_COMMAND = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Validate an action received from any backend (v2 or legacy). Returns null for anything unsafe or unknown,
 * including the removed 1.x "script" action. Hosts should only ever run actions that passed this check.
 */
export function sanitizeAction(input: unknown): ChatAction | null {
  if (!input || typeof input !== "object") return null;
  const a = input as Record<string, unknown>;
  if (a.type === "navigate" && typeof a.to === "string") {
    const to = a.to.trim();
    if (a.external === true) {
      try {
        const url = new URL(to);
        if (url.protocol !== "https:" && url.protocol !== "http:") return null;
      } catch {
        return null;
      }
      return { type: "navigate", to, external: true, label: typeof a.label === "string" ? a.label : undefined };
    }
    // internal paths only: "/x", never "//host" or "javascript:"
    if (!to.startsWith("/") || to.startsWith("//")) return null;
    return { type: "navigate", to, label: typeof a.label === "string" ? a.label : undefined };
  }
  if (a.type === "ui_command" && typeof a.command === "string" && SAFE_UI_COMMAND.test(a.command)) {
    const params = a.params && typeof a.params === "object" ? (a.params as Record<string, unknown>) : undefined;
    return { type: "ui_command", command: a.command, params, label: typeof a.label === "string" ? a.label : undefined };
  }
  if (a.type === "suggest_replies" && Array.isArray(a.replies)) {
    const replies = a.replies.filter((r): r is string => typeof r === "string").slice(0, 6);
    return replies.length ? { type: "suggest_replies", replies } : null;
  }
  return null;
}

/** Hangul-majority detection shared by client and server. */
export function detectLanguage(text: string): Language {
  if (!text) return "en";
  let hangul = 0;
  let letters = 0;
  for (const c of text) {
    const cp = c.codePointAt(0) ?? 0;
    if (cp >= 0xac00 && cp <= 0xd7a3) hangul++;
    if (/\p{L}/u.test(c)) letters++;
  }
  return letters > 0 && hangul / letters > 0.3 ? "ko" : "en";
}

/** Incremental Server-Sent Events parser (WHATWG event-stream format). Feed it decoded text chunks. */
export class SSEParser {
  private buffer = "";
  private eventName = "message";
  private dataLines: string[] = [];

  constructor(private readonly onEvent: (event: string, data: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    this.drain(false);
  }

  /** Flush a final event that was not followed by a blank line. */
  end(): void {
    this.drain(true);
    if (this.buffer) {
      this.line(this.buffer);
      this.buffer = "";
    }
    this.dispatch();
  }

  private drain(final: boolean): void {
    let nl: number;
    while ((nl = this.buffer.search(/\r\n|\r|\n/)) >= 0) {
      // A "\r" at the very end may be the first half of a "\r\n" split across chunks: wait for the next chunk.
      if (!final && this.buffer[nl] === "\r" && nl === this.buffer.length - 1) return;
      const line = this.buffer.slice(0, nl);
      const sepLen = this.buffer.startsWith("\r\n", nl) ? 2 : 1;
      this.buffer = this.buffer.slice(nl + sepLen);
      this.line(line);
    }
  }

  private line(line: string): void {
    if (line === "") {
      this.dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.eventName = value;
    else if (field === "data") this.dataLines.push(value);
  }

  private dispatch(): void {
    if (this.dataLines.length) this.onEvent(this.eventName, this.dataLines.join("\n"));
    this.eventName = "message";
    this.dataLines = [];
  }
}

/** Serialize one event in the format SSEParser reads. Used by the reference server. */
export function formatSSE(event: StreamEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}
