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
 *   GET  /v1/projects/:projectId/me              -> Identity (the verified caller)
 *   GET  /v1/projects/:projectId/documents       -> { documents: DocumentInfo[] } (readable by the caller)
 *   POST /v1/projects/:projectId/documents       -> DocumentInfo (RAG ingest, when enabled; owner-private by default)
 *   GET  /v1/projects/:projectId/documents/:id   -> DocumentInfo + preview (access re-checked on every open)
 *   PATCH/v1/projects/:projectId/documents/:id/access -> DocumentInfo (owner/admin only)
 *   DELETE /v1/projects/:projectId/documents/:id -> 204
 *   POST /v1/projects/:projectId/search          -> { results: Citation[] }
 *
 * Authentication: verified projects need `Authorization: Bearer <short-lived user token>` (or a trusted backend's
 * delegation). `x-chatbot-user` is only read by projects in explicit demo mode. See docs/SECURITY.md.
 */

export const PROTOCOL_VERSION = "2" as const;

/**
 * Header carrying a user id for projects in DEMO identity mode only. It is never authentication and verified projects
 * ignore it. See docs/SECURITY.md.
 */
export const USER_HEADER = "x-chatbot-user";

/** How a project establishes who is calling. "demo" is unauthenticated and only allowed in development. */
export interface AuthInfo {
  mode: "demo" | "verified";
  /** Ways a verified project accepts identity: user tokens (jwt) and/or trusted host backends (service). */
  methods: ("jwt" | "service")[];
}

/** The caller as the server verified it (GET /v1/projects/:id/me). */
export interface Identity {
  subject: string;
  tenantId: string;
  projectId: string;
  roles: string[];
  groups: string[];
  method: "jwt" | "delegated" | "service" | "demo";
  /** True when the identity is an unverified demo identity. */
  demo: boolean;
}

export type DocumentVisibility = "private" | "restricted" | "project";

export interface DocumentInfo {
  id: string;
  sourceId: string;
  title: string;
  url?: string;
  visibility: DocumentVisibility;
  /** Present only for the document's owner or a manager. */
  grants?: { users: string[]; groups: string[] };
  /** The caller owns this document. */
  owned: boolean;
  /** The caller may replace, share, unshare or delete it. */
  canManage: boolean;
  chunks?: number;
  updatedAt?: string;
  /** Only on GET /documents/:id: the start of the text, after the access check. */
  preview?: string;
}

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
  auth: AuthInfo;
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
  /** Deployment mode, and which projects run with unverified demo identity (always empty in production). */
  auth: { environment: "development" | "production"; demoProjects: string[] };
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
  /** Built-in knowledge: the document id, for opening the source (GET /documents/:id re-checks access). */
  documentId?: string;
  /** False when the caller can no longer open this source; its snippet is then removed. */
  available?: boolean;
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
