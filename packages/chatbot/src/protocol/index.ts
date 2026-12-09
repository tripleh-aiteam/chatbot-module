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
 * Message queue (server-authoritative; see docs/PROTOCOL.md "Message queue"):
 *   GET    …/conversations/:cid/queue                      -> QueueSnapshot
 *   POST   …/conversations/:cid/queue                      -> SubmitResponse (idempotent by clientSubmissionId)
 *   PATCH  …/conversations/:cid/queue/items/:itemId        -> QueueItem (edit a pending item; needs its version)
 *   DELETE …/conversations/:cid/queue/items/:itemId?version=n -> QueueItem (remove a pending item)
 *   POST   …/conversations/:cid/queue/clear                -> { cancelled, snapshot }
 *   POST   …/conversations/:cid/queue/stop | resume        -> QueueSnapshot
 *   POST   …/conversations/:cid/queue/items/:itemId/retry | skip -> QueueSnapshot
 *   GET    …/conversations/:cid/events                     -> text/event-stream of ConversationEvent
 *
 * Conversations (2.4):
 *   GET    /v1/projects/:projectId/conversations?q=text&limit=n -> { conversations: Conversation[] } (title or text match)
 *   GET    …/conversations/:cid                       -> Conversation (title, branch origin)
 *   PATCH  …/conversations/:cid                       -> Conversation (rename: { title })
 *   POST   …/conversations/:cid/branch                -> ConversationBranchResponse (edit or regenerate as a new branch)
 *
 * Conversation data lifecycle (2.3; see docs/DATA_LIFECYCLE.md):
 *   GET    …/conversations/:cid/export?format=json|markdown -> a download (ConversationExport as JSON, or Markdown)
 *   DELETE …/conversations/:cid                             -> ConversationDeleteResponse (owner only; 404 otherwise)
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
    /** Voice input and read-aloud (2.9). Absent when the project offers no voice. */
    voice?: VoiceInfo;
  };
  provider: { kind: string; model?: string };
  auth: AuthInfo;
}

/** What a project offers for voice (2.9). No URLs, keys or model names. */
export interface VoiceInfo {
  /** Absent: no transcription (no microphone button). */
  transcription?: {
    /** "mock" (deterministic, no audio analysed) or "whisper-http" (a Whisper-compatible service). */
    service: "mock" | "whisper-http";
    /** Where recordings are sent: "local" (infrastructure the operator controls) or "remote". */
    location: "local" | "remote";
    maxSeconds: number;
    maxBytes: number;
    /** Containers and codecs the server accepts. */
    formats: string[];
    /** Development review only: `?fault=` simulates failures. */
    simulatedFaults?: true;
  };
  /** "browser": read-aloud with the browser's own voices. localVoicesOnly: only voices the browser marks local. */
  speech: { mode: "browser" | "off"; localVoicesOnly: boolean };
}

/** POST /v1/projects/:id/transcriptions (2.9): text for the user to review. It is never sent as a message by itself. */
export interface TranscriptionResult {
  text: string;
  /** The language the service reported or was asked for. */
  language?: string;
  /** Measured from the container when possible. */
  durationMs?: number;
  /** False when the container does not allow measuring the duration (the byte limit still applied). */
  durationVerified: boolean;
  container: "webm" | "ogg" | "mp4" | "wav";
  codec: string;
  service: { kind: "mock" | "whisper-http"; location: "local" | "remote" };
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
  /** Set when this conversation was branched from another one (2.4). The original is never changed. */
  branchedFrom?: ConversationBranchOrigin;
}

/**
 * Where a branch came from. `edit`: the user changed an earlier message; `regenerate`: the user asked for a new answer
 * to an earlier message. The branch holds copies of every message BEFORE `messageId`; the original conversation keeps
 * all of its messages. `conversationId` may point to a conversation that was deleted later.
 */
export interface ConversationBranchOrigin {
  conversationId: string;
  messageId: string;
  kind: "edit" | "regenerate";
}

/** Longest conversation title (characters). */
export const MAX_TITLE_LENGTH = 120;

/**
 * POST …/conversations/:cid/branch. `fromMessageId` must be one of the conversation's own user messages. When the
 * original conversation still has waiting messages, `sourcePending` is required: "keep" (they keep running in the
 * original) or "cancel" (they are cancelled there). Without it the server answers 409 `source_has_pending`.
 */
export interface ConversationBranchRequest {
  fromMessageId: string;
  kind: "edit" | "regenerate";
  sourcePending?: "keep" | "cancel";
  title?: string;
  /** Idempotency key: a repeated request returns the branch the first one created. */
  clientRequestId?: string;
}

export interface ConversationBranchResponse {
  conversation: Conversation;
  /** Messages copied into the branch (all messages before fromMessageId). */
  copiedMessages: number;
  /** Waiting messages cancelled in the original (sourcePending "cancel"). */
  cancelledInSource: number;
  /** The message being edited or answered again, so a client can prefill or resend it. */
  source: { content: string; attachments: AttachmentRef[] };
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
  /**
   * complete; streaming (an answer being generated now); cancelled (stopped by the user, partial text kept);
   * interrupted (the outcome could not be established, for example the server stopped mid-answer); error.
   */
  status?: "complete" | "streaming" | "cancelled" | "interrupted" | "error";
  /** Actions offered with a completed answer (already sanitized; hosts still only run them on click). 2.2+. */
  actions?: ChatAction[];
  /** Which configured model wrote this answer (2.7). `fallback`: not the project's first choice. */
  answeredBy?: AnsweredBy;
}

export interface AnsweredBy {
  provider: string;
  model?: string;
  fallback: boolean;
}

/** GET /v1/projects/:id/me/usage (2.7): the caller's token use today (UTC) and the budgets that apply. */
export interface UsageReport {
  day: string;
  user: { requests: number; inputTokens: number; outputTokens: number; /** Seconds of audio transcribed today (2.9). */ audioSeconds?: number };
  budget: { dailyTokensPerUser?: number; remainingForUser?: number };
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
  /** Where in the source the passage is (2.5): page (1-based) and/or section heading. */
  location?: CitationLocation;
  /** The date from which the source's content applies, when the source states one (2.5, YYYY-MM-DD). */
  effectiveAt?: string;
}

export interface CitationLocation {
  page?: number;
  section?: string;
}

export interface AttachmentRef {
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  /** True when the server extracted text from the file and can use it as context. */
  textExtracted?: boolean;
  /** How the file was read (2.6). Absent for files uploaded before 2.6. */
  reading?: AttachmentReading;
}

/**
 * Why a file was not (fully) read (2.6):
 * - no_text: the file has no text layer (for example a scanned PDF) or is empty;
 * - ocr_not_configured: an image, and the project has no OCR service;
 * - unsupported_type: a type the server stores but does not read;
 * - unsupported_format: a variant the reader does not handle (for example ZIP64);
 * - encrypted: password-protected; corrupt: damaged or not what it claims;
 * - too_large: past a size or memory limit; timeout: reading took too long; ocr_failed: the OCR service failed.
 */
export type ReadingReason =
  | "no_text"
  | "ocr_not_configured"
  | "unsupported_type"
  | "unsupported_format"
  | "encrypted"
  | "corrupt"
  | "too_large"
  | "timeout"
  | "ocr_failed";

export interface AttachmentReading {
  /** read: text is available (maybe truncated). not_read: nothing to read or no reader. failed: the file could not be read. */
  status: "read" | "not_read" | "failed";
  reason?: ReadingReason;
  /** text, pdf, docx, xlsx, pptx, image or other. */
  format?: string;
  /** Pages (PDF) or slides (PPTX) in the file. */
  pages?: number;
  /** Pages read when fewer than `pages` (page limit or character limit). */
  pagesRead?: number;
  /** Characters kept for the model. */
  chars?: number;
  /** True when only the first part of the file is used. */
  truncated?: boolean;
  /** Set when OCR produced the text: where the OCR service runs, as the project config states. */
  ocr?: "local" | "remote";
}

/**
 * Actions an answer may ask the host UI to perform. Deliberately small and declarative.
 * There is NO action that executes generated code. Hosts decide what each action does.
 */
export type ChatAction =
  | { type: "navigate"; to: string; external?: boolean; label?: string }
  /**
   * A host operation. For projects that declare tools (2.8), `run` says where it runs ("client": the host page's
   * registered command; "server": the chatbot server calls the project's endpoint) and `confirm` asks the user to
   * confirm the exact parameters first.
   */
  | { type: "ui_command"; command: string; params?: Record<string, unknown>; label?: string; run?: "client" | "server"; confirm?: boolean }
  | { type: "suggest_replies"; replies: string[] };

/** GET /v1/projects/:id/app (2.8): the pages and tools of the host application that THIS user may use. */
export interface AppInfo {
  menu: { id: string; label: string; path: string; description?: string }[];
  tools: {
    name: string;
    label: string;
    description: string;
    run: "client" | "server";
    confirm: boolean;
    params: Record<string, { type: "string" | "number" | "integer" | "boolean"; description?: string; required?: boolean; enum?: (string | number)[] }>;
  }[];
  /**
   * Whether the project's models can propose these as buttons (2.8.1): "all", "some" (only some models in the
   * fallback chain), or "none" (the models only describe pages and tools in text; no buttons are proposed).
   */
  toolCalling: "all" | "some" | "none";
}

/** POST …/messages/:mid/actions/:index/check (2.8): the action as it may be run now, re-checked for this user. */
export interface ActionCheck {
  allowed: true;
  action: ChatAction;
  /** For server tools: an earlier run of this action (each runs at most once). */
  run?: ActionRunResult;
}

/** POST …/messages/:mid/actions/:index/run (2.8): the outcome of a server tool. */
export interface ActionRunResult {
  status: "done" | "failed";
  /** Short text from the project's endpoint (shown as text, never as HTML). */
  message?: string;
  error?: { code: string; message: string };
  /** True when this action had already run: the earlier outcome is returned and nothing ran again. */
  alreadyRun?: boolean;
}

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
  /**
   * Idempotency key for this submission (any unique string up to 100 characters, for example a UUID). Sending the same
   * key again returns the original item instead of a second answer. Generated by the server when omitted.
   */
  clientSubmissionId?: string;
}

export interface ChatResponse {
  conversationId: string;
  message: Message;
  actions?: ChatAction[];
}

export interface ErrorBody {
  error: { code: string; message: string; retryable?: boolean };
}

/**
 * Server-Sent Event payloads of POST /chat/stream, in the order they normally arrive:
 * queued, start, citations?, token*, action*, done | error. The answer is generated by the server's queue: closing this
 * stream does NOT stop it (use POST …/queue/stop).
 */
export type StreamEvent =
  | { event: "queued"; data: { conversationId: string; itemId: string; position: number; clientSubmissionId: string; created: boolean } }
  | { event: "start"; data: { conversationId: string; userMessageId: string; messageId: string; provider: string; model?: string } }
  | { event: "citations"; data: { citations: Citation[] } }
  | { event: "token"; data: { delta: string } }
  | { event: "action"; data: { action: ChatAction } }
  | { event: "done"; data: { messageId: string; finishReason: "stop" | "length" | "cancelled"; usage?: { inputTokens?: number; outputTokens?: number } } }
  | { event: "error"; data: { code: string; message: string; retryable?: boolean } };

export type StreamEventName = StreamEvent["event"];

// --- server-authoritative message queue (see docs/PROTOCOL.md "Message queue") ------------------------------------------

/**
 * queued      waiting; may be edited or removed
 * running     claimed by a worker; an answer is being generated
 * completed   answered
 * failed      the answer failed (the outcome is known); waits for retry or skip
 * cancelled   removed before it ran, or stopped while running (partial text kept)
 * interrupted the server lost the run after the model was called, so the outcome is unknown; never repeated
 *             automatically; waits for retry or skip
 */
export type QueueItemState = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

/** idle: nothing running, pending items start automatically; running: an answer is being generated; paused: waits for Resume. */
export type ConversationQueueState = "idle" | "running" | "paused";

/**
 * stopped       the user pressed Stop
 * failed        an answer failed
 * auth_required the owner's authorization lapsed before the next item could start (sign in again, then Resume)
 * recovery      a run was lost (for example a server restart) after the model was called: decide retry or skip
 */
export type QueuePauseReason = "stopped" | "failed" | "auth_required" | "recovery";

export interface QueueItem {
  id: string;
  conversationId: string;
  clientSubmissionId: string;
  /** Submission order within the conversation (stable, server-assigned). */
  position: number;
  state: QueueItemState;
  content: string;
  attachmentIds: string[];
  /** Optimistic-concurrency version: send it back with edit, remove, retry and skip. */
  version: number;
  /** Number of answer attempts started for this item. */
  attempts: number;
  userMessageId?: string;
  answerMessageId?: string;
  error?: { code: string; message: string };
  /** A failed or interrupted item that waits for Retry or Skip. */
  needsDecision: boolean;
  createdAt: string;
  updatedAt: string;
}

/** The authoritative queue state of one conversation (GET …/queue, and the `snapshot` event). */
export interface QueueSnapshot {
  conversationId: string;
  state: ConversationQueueState;
  pauseReason?: QueuePauseReason;
  /** Human-readable reason for a pause (safe to show). */
  pauseMessage?: string;
  /** Increases on every change of the queue or its items. */
  version: number;
  /** Most pending items the server accepts for this conversation. */
  limit: number;
  /** Items waiting to run, in submission order. */
  pending: QueueItem[];
  /** The item being answered now, with the answer text generated so far. */
  active?: { item: QueueItem; runId: string; messageId?: string; text: string; cancelRequested: boolean };
  /** Failed or interrupted items waiting for a decision (Retry or Skip). */
  attention: QueueItem[];
  /** False in memory demo mode: the queue is lost when the server stops. */
  durable: boolean;
  /** Until when the owner's last verified authorization lets queued items start. */
  authValidUntil?: string;
}

export interface SubmitResponse {
  item: QueueItem;
  /** False when this clientSubmissionId was already accepted: the original item is returned, nothing new is queued. */
  created: boolean;
  snapshot: QueueSnapshot;
}

/** Events of GET …/conversations/:id/events. Token offsets let clients drop text they already have after a reconnect. */
export type ConversationEvent =
  | { event: "snapshot"; data: QueueSnapshot }
  | { event: "run.started"; data: { runId: string; itemId: string; userMessageId: string; messageId: string } }
  | { event: "run.citations"; data: { runId: string; messageId: string; citations: Citation[] } }
  | { event: "run.token"; data: { runId: string; messageId: string; offset: number; delta: string } }
  | { event: "run.action"; data: { runId: string; messageId: string; action: ChatAction } }
  | { event: "run.finished"; data: { runId: string; itemId: string; messageId: string; state: QueueItemState } }
  /** The token that opened this stream expired: reconnect with a new one. */
  | { event: "auth_expired"; data: Record<string, never> }
  /** The conversation was deleted (in this or another tab, or by retention). The stream ends; do not reconnect. 2.3+. */
  | { event: "conversation.deleted"; data: { conversationId: string } };

// --- conversation data lifecycle (2.3) -----------------------------------------------------------------------------------

export type ExportFormat = "json" | "markdown";
export const EXPORT_FORMAT_ID = "triple-h-chatbot.conversation-export" as const;

/** An attachment as exported: metadata only. File contents are never part of an export. */
export interface ExportedAttachment {
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  contentIncluded: false;
}

/**
 * A citation as exported. `available: false` means the caller can no longer open the source: its excerpt is removed
 * (the same rule as GET …/messages). Excerpts are never added beyond what the citation itself showed.
 */
export interface ExportedCitation {
  index: number;
  title: string;
  sourceId: string;
  url?: string;
  snippet?: string;
  available: boolean;
}

export interface ExportedMessage {
  id: string;
  role: Role;
  /** complete, streaming (being generated when exported), cancelled (stopped), interrupted, error. */
  status: NonNullable<Message["status"]>;
  createdAt: string;
  content: string;
  citations?: ExportedCitation[];
  attachments?: ExportedAttachment[];
  /** Actions that were offered with the answer: INERT history. Importing or viewing an export never runs them. */
  recordedActions?: {
    inert: true;
    action: ChatAction;
    /**
     * What happened when a SERVER tool was run (2.8.1), as recorded: "done", "failed", or "unknown" (it started but
     * its end was not recorded, so it may or may not have happened). Absent when it was never run, and for pages and
     * client tools (the page handles those; no outcome is recorded).
     */
    outcome?: { status: "done" | "failed" | "unknown"; message?: string; error?: { code: string; message: string }; at: string };
  }[];
  /** Why an answer failed or was interrupted. */
  error?: { code: string; message: string };
}

/** GET …/conversations/:cid/export?format=json. Version 1. */
export interface ConversationExport {
  format: typeof EXPORT_FORMAT_ID;
  version: 1;
  exportedAt: string;
  /** Plain-language notes about what the export does and does not contain. */
  notices: { attachments: string; actions: string; citations: string; modelInput: string };
  conversation: Conversation;
  queue: { state: ConversationQueueState; pauseReason?: QueuePauseReason };
  messages: ExportedMessage[];
  /** Messages that were submitted but never answered: still waiting, or removed/cleared before they ran. */
  unansweredSubmissions: { position: number; state: QueueItemState; content: string; attachments: ExportedAttachment[]; createdAt: string; error?: { code: string; message: string } }[];
}

/** DELETE …/conversations/:cid. */
export interface ConversationDeleteResponse {
  conversationId: string;
  deleted: true;
  /** The same owner had already deleted it (a repeated request; nothing else happened). */
  alreadyDeleted: boolean;
  /** Answers that were being generated and were stopped. Text already sent to a model provider cannot be recalled. */
  stoppedAnswers: number;
  /** Attachments deleted with the conversation (their files are removed by a background clean-up job). */
  attachmentsDeleted: number;
  /** Attachments kept because another of your conversations still uses them. */
  attachmentsKept: number;
}

/** Serialize a conversation event (with an SSE id) in the format SSEParser reads. */
export function formatConversationEvent(e: ConversationEvent, id?: string): string {
  return `${id ? `id: ${id}\n` : ""}event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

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
    const out: ChatAction = { type: "ui_command", command: a.command, params, label: typeof a.label === "string" ? a.label : undefined };
    if (a.run === "client" || a.run === "server") out.run = a.run;
    if (a.confirm === true) out.confirm = true;
    return out;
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

export { checkCitations, citationMarkers, type CitationCheck } from "./citations.js";

/** Serialize one event in the format SSEParser reads. Used by the reference server. */
export function formatSSE(event: StreamEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}
