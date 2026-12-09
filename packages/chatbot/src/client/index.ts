/**
 * @triple-h/chatbot/client — framework-independent headless client for the v2 protocol.
 *
 * Works in browsers and Node 20+ (uses fetch, ReadableStream, TextDecoder, AbortController).
 * Build any UI on top of it, or use the React components from "@triple-h/chatbot/react".
 */

import {
  SSEParser,
  USER_HEADER,
  sanitizeAction,
  type ActionCheck,
  type ActionRunResult,
  type AppInfo,
  type AttachmentRef,
  type ChatAction,
  type ChatRequest,
  type ChatResponse,
  type Citation,
  type Conversation,
  type ConversationBranchRequest,
  type ConversationBranchResponse,
  type ConversationDeleteResponse,
  type ConversationEvent,
  type ConversationExport,
  type ExportFormat,
  type DocumentInfo,
  type DocumentVisibility,
  type ErrorBody,
  type Identity,
  type UsageReport,
  type HealthResponse,
  type Message,
  type ProjectInfo,
  type QueueItem,
  type QueueSnapshot,
  type StreamEvent,
  type SubmitResponse,
  type TranscriptionResult,
} from "../protocol/index.js";

export * from "../protocol/index.js";

/**
 * Returns a short-lived user access token from the HOST application (its sign-in session), or null when signed out.
 * `forceRefresh` asks for a new token after the server said the current one is no longer valid.
 */
export type TokenProvider = (opts: { forceRefresh: boolean }) => string | null | undefined | Promise<string | null | undefined>;

export interface ChatClientOptions {
  /** Backend base URL, for example "http://127.0.0.1:4311". */
  baseUrl: string;
  /** Project this client talks to, for example "example-docs". */
  projectId: string;
  /**
   * Verified projects: the token callback. Each request asks it for the current token and sends
   * `Authorization: Bearer <token>`. Read requests that get 401 ask once more with forceRefresh and retry; chat and
   * other writes are NEVER repeated automatically (the app decides, after the user reconnects).
   */
  getToken?: TokenProvider;
  /**
   * Demo projects only: a user id sent as x-chatbot-user. It is not authentication; verified projects ignore it. It is
   * not sent when getToken is set. With getToken it is only used to keep per-user local state apart.
   */
  userId?: string;
  /** Extra headers per request, for example the host app's own session token. Never put server keys here. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Custom fetch (tests, proxies). Defaults to globalThis.fetch. */
  fetch?: typeof fetch;
}

export interface StreamHandlers {
  onStart?: (data: Extract<StreamEvent, { event: "start" }>["data"]) => void;
  onCitations?: (citations: Citation[]) => void;
  onToken?: (delta: string, fullText: string) => void;
  onAction?: (action: ChatAction) => void;
}

export interface StreamResult {
  conversationId: string;
  messageId: string;
  text: string;
  citations: Citation[];
  actions: ChatAction[];
  finishReason: "stop" | "length" | "cancelled";
}

export class ChatbotError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ChatbotError";
  }

  /** The server needs a (new) sign-in: show a reconnect state, do not retry the same request on your own. */
  get authRequired(): boolean {
    return this.status === 401;
  }

  /** Signed in, but not allowed (for example not a member of the project). */
  get forbidden(): boolean {
    return this.status === 403;
  }
}

export class ChatClient {
  readonly baseUrl: string;
  readonly projectId: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ChatClientOptions) {
    if (!options.baseUrl) throw new Error("ChatClient: baseUrl is required");
    if (!options.projectId) throw new Error("ChatClient: projectId is required");
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.projectId = options.projectId;
    this.fetchImpl = options.fetch ?? ((...args) => globalThis.fetch(...args));
  }

  private projectPath(path = ""): string {
    return `${this.baseUrl}/v1/projects/${encodeURIComponent(this.projectId)}${path}`;
  }

  private async headers(extra?: Record<string, string>, forceRefresh = false): Promise<Record<string, string>> {
    const h: Record<string, string> = { ...(await this.options.headers?.()), ...extra };
    if (this.options.getToken) {
      const token = await this.options.getToken({ forceRefresh });
      if (token) h.authorization = `Bearer ${token}`;
    } else if (this.options.userId) {
      h[USER_HEADER] = this.options.userId;
    }
    return h;
  }

  /** Ask the host for a fresh token (after a reconnect). Returns true when one was obtained. */
  async refreshToken(): Promise<boolean> {
    return !!(await this.options.getToken?.({ forceRefresh: true }));
  }

  private async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    const contentType = init.body && !isForm ? { "content-type": "application/json" } : undefined;
    const method = (init.method ?? "GET").toUpperCase();
    const send = async (refresh: boolean) => {
      const headers = await this.headers(contentType, refresh);
      try {
        return await this.fetchImpl(url, { ...init, headers });
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        throw new ChatbotError(`Could not reach the chatbot backend: ${(e as Error).message}`, "network", undefined, true);
      }
    };
    let res = await send(false);
    // Only idempotent reads are retried, once, with a refreshed token. Writes are never repeated automatically.
    if (res.status === 401 && method === "GET" && this.options.getToken) {
      await res.body?.cancel().catch(() => undefined);
      res = await send(true);
    }
    if (!res.ok) throw await toError(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  health(): Promise<HealthResponse> {
    return this.json(`${this.baseUrl}/v1/health`);
  }

  project(): Promise<ProjectInfo> {
    return this.json(this.projectPath());
  }

  /**
   * The caller's conversations, most recently active first. `query` keeps those whose title or message text contains
   * it (any case; at most 200 characters). `limit` 1-200 (default 50).
   */
  listConversations(opts: { query?: string; limit?: number } = {}): Promise<Conversation[]> {
    const qs = new URLSearchParams();
    if (opts.query?.trim()) qs.set("q", opts.query.trim());
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs}` : "";
    return this.json<{ conversations: Conversation[] }>(this.projectPath(`/conversations${suffix}`)).then((r) => r.conversations);
  }

  /** One of your conversations (title, branch origin). 404 when it is not yours or does not exist. */
  getConversation(conversationId: string): Promise<Conversation> {
    return this.json(this.projectPath(`/conversations/${encodeURIComponent(conversationId)}`));
  }

  /** Rename one of your conversations (1-120 characters; control characters become spaces). */
  renameConversation(conversationId: string, title: string): Promise<Conversation> {
    return this.json(this.projectPath(`/conversations/${encodeURIComponent(conversationId)}`), { method: "PATCH", body: JSON.stringify({ title }) });
  }

  /**
   * Start a new branch from one of your messages (edit it, or ask for a new answer). The original conversation is not
   * changed. If it still has waiting messages, pass `sourcePending` ("keep" or "cancel"); otherwise the server answers
   * 409 `source_has_pending`. Send the edited (or same) text to the returned conversation afterwards.
   */
  branchConversation(conversationId: string, request: ConversationBranchRequest): Promise<ConversationBranchResponse> {
    return this.json(this.projectPath(`/conversations/${encodeURIComponent(conversationId)}/branch`), {
      method: "POST",
      body: JSON.stringify({ clientRequestId: newId(), ...request }),
    });
  }

  /** With clientRequestId, retrying the same request returns the same conversation (no duplicates). */
  createConversation(title?: string, clientRequestId?: string): Promise<Conversation> {
    return this.json(this.projectPath("/conversations"), { method: "POST", body: JSON.stringify({ title, clientRequestId }) });
  }

  // --- conversation data lifecycle (2.3; see docs/DATA_LIFECYCLE.md) -----------------------------------------------

  /**
   * Download an export of one of your conversations: "json" (complete, ConversationExport) or "markdown" (a readable
   * transcript). Attachment files are NOT included (names, types and sizes only); recorded actions are inert history.
   * Returns the text and the server's safe file name (for a download link).
   */
  async exportConversation(conversationId: string, format: ExportFormat = "json"): Promise<{ filename: string; contentType: string; text: string }> {
    const url = this.projectPath(`/conversations/${encodeURIComponent(conversationId)}/export?format=${format}`);
    const send = async (refresh: boolean) => {
      try {
        return await this.fetchImpl(url, { headers: await this.headers(undefined, refresh) });
      } catch (e) {
        throw new ChatbotError(`Could not reach the chatbot backend: ${(e as Error).message}`, "network", undefined, true);
      }
    };
    let res = await send(false);
    if (res.status === 401 && this.options.getToken) {
      await res.body?.cancel().catch(() => undefined);
      res = await send(true);
    }
    if (!res.ok) throw await toError(res);
    const disposition = res.headers.get("content-disposition") ?? "";
    const name = /filename="([A-Za-z0-9._-]{1,120})"/.exec(disposition)?.[1];
    return {
      filename: name ?? `chatbot-conversation-${conversationId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8) || "export"}.${format === "json" ? "json" : "md"}`,
      contentType: res.headers.get("content-type") ?? (format === "json" ? "application/json" : "text/markdown"),
      text: await res.text(),
    };
  }

  /** The JSON export, parsed. */
  async exportConversationJson(conversationId: string): Promise<ConversationExport> {
    return JSON.parse((await this.exportConversation(conversationId, "json")).text) as ConversationExport;
  }

  /**
   * Delete one of your conversations for good: its messages, waiting messages and the attachments only it uses. A
   * running answer is stopped (text already sent to a model provider cannot be recalled). Other tabs watching it get a
   * `conversation.deleted` event. Repeating the call is safe (alreadyDeleted: true). 404 means it does not exist for
   * you: never existed, belongs to someone else, or was already removed (for example by retention).
   */
  deleteConversation(conversationId: string): Promise<ConversationDeleteResponse> {
    return this.json(this.projectPath(`/conversations/${encodeURIComponent(conversationId)}`), { method: "DELETE" });
  }

  // --- message queue (server-authoritative; see docs/PROTOCOL.md "Message queue") ---------------------------------

  private queuePath(conversationId: string, rest = ""): string {
    return this.projectPath(`/conversations/${encodeURIComponent(conversationId)}/queue${rest}`);
  }

  /** The authoritative queue state of a conversation (pending items, the active answer, pause state). */
  queue(conversationId: string): Promise<QueueSnapshot> {
    return this.json(this.queuePath(conversationId));
  }

  /**
   * Submit a message. It is answered after earlier messages of the conversation, one at a time, even when this tab
   * closes. `clientSubmissionId` makes it idempotent: generate it ONCE per message and reuse it on retries. A network
   * failure is retried here (same key, so never a second answer); 4xx answers are not retried.
   */
  async submit(
    conversationId: string,
    message: { clientSubmissionId?: string; message: string; attachmentIds?: string[]; language?: ChatRequest["language"]; context?: ChatRequest["context"]; useKnowledge?: boolean },
    opts: { attempts?: number } = {},
  ): Promise<SubmitResponse> {
    const body = JSON.stringify({ ...message, clientSubmissionId: message.clientSubmissionId ?? newId() });
    const attempts = opts.attempts ?? 3;
    for (let i = 1; ; i++) {
      try {
        return await this.json<SubmitResponse>(this.queuePath(conversationId), { method: "POST", body });
      } catch (e) {
        const transport = e instanceof ChatbotError && (e.code === "network" || (e.status !== undefined && e.status >= 502));
        if (!transport || i >= attempts) throw e;
        await new Promise((r) => setTimeout(r, 300 * i));
      }
    }
  }

  /** Change a pending message. `version` is the item's current version (409 stale_version / not_pending otherwise). */
  editQueued(conversationId: string, itemId: string, message: string, version: number, attachmentIds?: string[]): Promise<QueueItem> {
    return this.json(this.queuePath(conversationId, `/items/${encodeURIComponent(itemId)}`), { method: "PATCH", body: JSON.stringify({ message, version, attachmentIds }) });
  }

  /** Remove a pending message (it is never answered). */
  removeQueued(conversationId: string, itemId: string, version: number): Promise<QueueItem> {
    return this.json(this.queuePath(conversationId, `/items/${encodeURIComponent(itemId)}?version=${version}`), { method: "DELETE" });
  }

  /** Remove pending messages; with upToPosition only those you have seen (a message sent meanwhile from another tab stays). */
  clearQueue(conversationId: string, upToPosition?: number): Promise<{ cancelled: number; snapshot: QueueSnapshot }> {
    return this.json(this.queuePath(conversationId, "/clear"), { method: "POST", body: JSON.stringify({ upToPosition }) });
  }

  /** Stop the answer being generated (its partial text is kept) and pause the queue until resumeQueue(). */
  stopQueue(conversationId: string): Promise<QueueSnapshot> {
    return this.json(this.queuePath(conversationId, "/stop"), { method: "POST", body: "{}" });
  }

  /** Continue a paused queue. Failed or interrupted messages waiting for a decision are skipped. */
  resumeQueue(conversationId: string): Promise<QueueSnapshot> {
    return this.json(this.queuePath(conversationId, "/resume"), { method: "POST", body: "{}" });
  }

  /** Answer a failed or interrupted message again (a new attempt), then continue. */
  retryQueued(conversationId: string, itemId: string, version: number): Promise<QueueSnapshot> {
    return this.json(this.queuePath(conversationId, `/items/${encodeURIComponent(itemId)}/retry`), { method: "POST", body: JSON.stringify({ version }) });
  }

  /** Leave a failed or interrupted message as it is, then continue. */
  skipQueued(conversationId: string, itemId: string, version: number): Promise<QueueSnapshot> {
    return this.json(this.queuePath(conversationId, `/items/${encodeURIComponent(itemId)}/skip`), { method: "POST", body: JSON.stringify({ version }) });
  }

  /**
   * Follow a conversation live: a snapshot first, then run.* events and a new snapshot after every change, across
   * reconnects (with backoff). A dropped connection is NOT a Stop: the server keeps answering, and the next snapshot
   * catches up. Token events carry offsets: `applyToken` drops text you already have. Stops on 401 (onAuthRequired),
   * on 404 (onError), when the conversation is deleted (a `conversation.deleted` event, then status "closed"), or close().
   */
  watch(conversationId: string, handlers: WatchHandlers): { close: () => void } {
    let closed = false;
    let controller: AbortController | null = null;
    const run = async () => {
      let delay = 500;
      while (!closed) {
        controller = new AbortController();
        try {
          handlers.onStatus?.("connecting");
          const ended = await this.watchOnce(conversationId, handlers, controller.signal, () => {
            delay = 500;
            handlers.onStatus?.("live");
          });
          if (ended === "deleted") {
            // never reconnect to a deleted conversation
            handlers.onStatus?.("closed");
            return;
          }
        } catch (e) {
          if (closed) return;
          if (e instanceof ChatbotError && e.authRequired) {
            handlers.onStatus?.("auth_required");
            handlers.onAuthRequired?.();
            return;
          }
          if (e instanceof ChatbotError && (e.status === 404 || e.status === 403)) {
            handlers.onStatus?.("closed");
            handlers.onError?.(e);
            return;
          }
        }
        if (closed) return;
        handlers.onStatus?.("reconnecting");
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 10_000);
      }
    };
    void run();
    return {
      close: () => {
        closed = true;
        controller?.abort();
      },
    };
  }

  private async watchOnce(conversationId: string, handlers: WatchHandlers, signal: AbortSignal, onOpen: () => void): Promise<"deleted" | void> {
    const url = this.projectPath(`/conversations/${encodeURIComponent(conversationId)}/events`);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: await this.headers({ accept: "text/event-stream" }), signal });
      if (res.status === 401 && this.options.getToken) {
        await res.body?.cancel().catch(() => undefined);
        res = await this.fetchImpl(url, { headers: await this.headers({ accept: "text/event-stream" }, true), signal });
      }
    } catch (e) {
      if (isAbort(e)) return;
      throw new ChatbotError(`Could not reach the chatbot backend: ${(e as Error).message}`, "network", undefined, true);
    }
    if (!res.ok) throw await toError(res);
    if (!res.body) return;
    onOpen();
    let expired = false;
    let deleted = false;
    const parser = new SSEParser((name, raw) => {
      let data: any;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
      if (name === "auth_expired") expired = true;
      else {
        if (name === "conversation.deleted") deleted = true;
        handlers.onEvent({ event: name, data } as ConversationEvent);
      }
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.end();
    } catch (e) {
      if (isAbort(e)) return;
    }
    // the stream's token expired: the next loop iteration reconnects with a fresh token from getToken
    void expired;
    if (deleted) return "deleted";
  }

  messages(conversationId: string): Promise<Message[]> {
    return this.json<{ messages: Message[] }>(
      this.projectPath(`/conversations/${encodeURIComponent(conversationId)}/messages`),
    ).then((r) => r.messages);
  }

  async uploadAttachment(file: Blob, name = (file as File).name ?? "upload"): Promise<AttachmentRef> {
    const form = new FormData();
    form.append("file", file, name);
    return this.json(this.projectPath("/attachments"), { method: "POST", body: form });
  }

  /** Who the server verified this client as. */
  me(): Promise<Identity> {
    return this.json(this.projectPath("/me"));
  }

  /** The caller's own token use today (UTC) and the daily budget that applies, if any (2.7). */
  myUsage(): Promise<UsageReport> {
    return this.json(this.projectPath("/me/usage"));
  }

  /** The host application's pages and tools that this user may use (2.8; empty lists for projects without `app`). */
  appInfo(language: "en" | "ko" = "en"): Promise<AppInfo> {
    return this.json(this.projectPath(`/app?lang=${language}`));
  }

  /**
   * Re-check an offered action for this user now (2.8). Resolves with the action as it may run (labels and validated
   * parameters from the server); rejects with ChatbotError 403 `action_not_allowed` when it is no longer allowed.
   */
  checkAction(conversationId: string, messageId: string, index: number, language: "en" | "ko" = "en"): Promise<ActionCheck> {
    return this.json(this.actionPath(conversationId, messageId, index, "check", language), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  }

  /** Run a SERVER tool once (2.8). `confirmed` must be true for tools that ask for confirmation. Never repeats a run. */
  runAction(conversationId: string, messageId: string, index: number, opts: { confirmed?: boolean } = {}): Promise<ActionRunResult> {
    return this.json(this.actionPath(conversationId, messageId, index, "run"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmed: opts.confirmed === true }) });
  }

  /**
   * Turn a recording into text for the user to REVIEW (2.9). Works without any browser recording API: pass a Blob or
   * raw bytes with their content type (audio/webm, audio/ogg, audio/mp4 or audio/wav). Nothing is sent as a chat
   * message. Never retried automatically, not even after a 401: a refused or uncertain request is reported, and the
   * caller decides whether to try again. Pass `signal` to cancel (the server then stops waiting for the service).
   */
  async transcribe(
    audio: Blob | ArrayBuffer | Uint8Array,
    opts: { contentType: string; language?: "en" | "ko" | "auto"; durationMs?: number; signal?: AbortSignal },
  ): Promise<TranscriptionResult> {
    const q = opts.language && opts.language !== "auto" ? `?language=${opts.language}` : "";
    const headers = await this.headers({ "content-type": opts.contentType, ...(opts.durationMs !== undefined ? { "x-audio-duration-ms": String(Math.round(opts.durationMs)) } : {}) });
    const body = audio instanceof Uint8Array ? new Uint8Array(audio) : audio;
    let res: Response;
    try {
      res = await this.fetchImpl(this.projectPath(`/transcriptions${q}`), { method: "POST", headers, body: body as RequestInit["body"], signal: opts.signal });
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      throw new ChatbotError(`Could not reach the chatbot backend: ${(e as Error).message}`, "network", undefined, false);
    }
    if (!res.ok) throw await toError(res);
    return (await res.json()) as TranscriptionResult;
  }

  private actionPath(conversationId: string, messageId: string, index: number, op: "check" | "run", language: "en" | "ko" = "en"): string {
    const e = encodeURIComponent;
    return this.projectPath(`/conversations/${e(conversationId)}/messages/${e(messageId)}/actions/${index}/${op}${op === "check" ? `?lang=${language}` : ""}`);
  }

  /** Knowledge the caller may read (built-in store). */
  listDocuments(): Promise<DocumentInfo[]> {
    return this.json<{ documents: DocumentInfo[] }>(this.projectPath("/documents")).then((r) => r.documents);
  }

  /** Opens a source; the server re-checks access every time (404 when not allowed or gone). */
  openDocument(id: string): Promise<DocumentInfo> {
    return this.json(this.projectPath(`/documents/${encodeURIComponent(id)}`));
  }

  /**
   * Add or replace one of YOUR documents. New documents are private unless you ask (and may) share them.
   * Give `text`, or (2.6) `attachmentId` of a file you uploaded: the server reads the file again (PDF pages, DOCX
   * headings, sheets, slides) and the title defaults to the file name.
   */
  addDocument(
    doc: { sourceId?: string; url?: string; effectiveAt?: string; visibility?: DocumentVisibility; users?: string[]; groups?: string[] } & (
      | { title: string; text: string; attachmentId?: never }
      | { title?: string; attachmentId: string; text?: never }
    ),
  ): Promise<DocumentInfo> {
    return this.json(this.projectPath("/documents"), { method: "POST", body: JSON.stringify(doc) });
  }

  setDocumentAccess(id: string, access: { visibility: DocumentVisibility; users?: string[]; groups?: string[] }): Promise<DocumentInfo> {
    return this.json(this.projectPath(`/documents/${encodeURIComponent(id)}/access`), { method: "PATCH", body: JSON.stringify(access) });
  }

  deleteDocument(id: string): Promise<void> {
    return this.json(this.projectPath(`/documents/${encodeURIComponent(id)}`), { method: "DELETE" });
  }

  search(query: string): Promise<Citation[]> {
    return this.json<{ results: Citation[] }>(this.projectPath("/search"), { method: "POST", body: JSON.stringify({ query }) }).then((r) => r.results);
  }

  /** Single-shot answer (no streaming). */
  send(request: ChatRequest): Promise<ChatResponse> {
    return this.json(this.projectPath("/chat"), { method: "POST", body: JSON.stringify(request) });
  }

  /**
   * One streamed turn (submits through the server's queue and follows that message). Resolves when its answer ends.
   * Aborting `signal` stops READING and resolves with finishReason "cancelled"; the server keeps answering (call
   * stopQueue(conversationId) to stop it). For type-while-answering, use submit() + watch() instead.
   */
  async stream(request: ChatRequest, handlers: StreamHandlers = {}, signal?: AbortSignal): Promise<StreamResult> {
    const result: StreamResult = {
      conversationId: request.conversationId ?? "",
      messageId: "",
      text: "",
      citations: [],
      actions: [],
      finishReason: "stop",
    };
    let res: Response;
    // The token is taken once, before sending. A 401 answer means nothing was generated; the request is NOT retried here.
    const headers = await this.headers({ "content-type": "application/json", accept: "text/event-stream" });
    try {
      res = await this.fetchImpl(this.projectPath("/chat/stream"), {
        method: "POST",
        headers,
        body: JSON.stringify(request),
        signal,
      });
    } catch (e) {
      if (isAbort(e)) return { ...result, finishReason: "cancelled" };
      throw new ChatbotError(`Could not reach the chatbot backend: ${(e as Error).message}`, "network", undefined, true);
    }
    if (!res.ok) throw await toError(res);
    if (!res.body) throw new ChatbotError("The response has no body", "no_body");

    let failure: ChatbotError | null = null;
    let finished = false;
    const parser = new SSEParser((name, raw) => {
      let data: any;
      try {
        data = JSON.parse(raw);
      } catch {
        return; // ignore malformed events
      }
      switch (name) {
        case "start":
          result.conversationId = data.conversationId;
          result.messageId = data.messageId;
          handlers.onStart?.(data);
          break;
        case "citations":
          result.citations = Array.isArray(data.citations) ? data.citations : [];
          handlers.onCitations?.(result.citations);
          break;
        case "token":
          if (typeof data.delta === "string") {
            result.text += data.delta;
            handlers.onToken?.(data.delta, result.text);
          }
          break;
        case "action": {
          const action = sanitizeAction(data.action);
          if (action) {
            result.actions.push(action);
            handlers.onAction?.(action);
          }
          break;
        }
        case "done":
          finished = true;
          result.messageId = data.messageId || result.messageId;
          result.finishReason = data.finishReason || "stop";
          break;
        case "error":
          failure = new ChatbotError(data.message || "The chatbot failed to answer", data.code || "stream_error", undefined, !!data.retryable);
          break;
      }
    });

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.end();
    } catch (e) {
      if (isAbort(e)) return { ...result, finishReason: "cancelled" };
      throw new ChatbotError(`The answer was interrupted: ${(e as Error).message}`, "interrupted", undefined, true);
    }
    if (failure) throw failure;
    if (!finished) throw new ChatbotError("The answer ended before it was complete", "incomplete", undefined, true);
    return result;
  }
}

export type WatchStatus = "connecting" | "live" | "reconnecting" | "auth_required" | "closed";

export interface WatchHandlers {
  onEvent: (e: ConversationEvent) => void;
  onStatus?: (s: WatchStatus) => void;
  /** 401: the host must sign the user in again. Watching stops; call watch() again afterwards. */
  onAuthRequired?: () => void;
  onError?: (e: ChatbotError) => void;
}

/**
 * Apply a run.token event to text you already have: returns the new text, or null when the event does not continue
 * it (a gap: wait for the next snapshot). Overlapping text (seen before a reconnect) is never duplicated.
 */
export function applyToken(current: string, offset: number, delta: string): string | null {
  if (offset > current.length) return null;
  const end = offset + delta.length;
  if (end <= current.length) return current; // already have it
  return current + delta.slice(current.length - offset);
}

/** A random id for idempotency keys (crypto.randomUUID where available). */
export function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function isAbort(e: unknown): boolean {
  return !!e && typeof e === "object" && (e as { name?: string }).name === "AbortError";
}

async function toError(res: Response): Promise<ChatbotError> {
  let body: ErrorBody | null = null;
  try {
    body = (await res.json()) as ErrorBody;
  } catch {
    /* not JSON */
  }
  const code = body?.error?.code ?? `http_${res.status}`;
  const message = body?.error?.message ?? `Request failed with status ${res.status}`;
  return new ChatbotError(message, code, res.status, body?.error?.retryable ?? res.status >= 500);
}
