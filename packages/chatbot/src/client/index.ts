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
  type AttachmentRef,
  type ChatAction,
  type ChatRequest,
  type ChatResponse,
  type Citation,
  type Conversation,
  type ErrorBody,
  type HealthResponse,
  type Message,
  type ProjectInfo,
  type StreamEvent,
} from "../protocol/index.js";

export * from "../protocol/index.js";

export interface ChatClientOptions {
  /** Backend base URL, for example "http://127.0.0.1:4311". */
  baseUrl: string;
  /** Project this client talks to, for example "digital-twin". */
  projectId: string;
  /** Host application's user id, sent as the x-chatbot-user header. Identification only. */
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

  private async headers(extra?: Record<string, string>): Promise<Record<string, string>> {
    const h: Record<string, string> = { ...(await this.options.headers?.()), ...extra };
    if (this.options.userId) h[USER_HEADER] = this.options.userId;
    return h;
  }

  private async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    const res = await this.fetchImpl(url, {
      ...init,
      headers: await this.headers(init.body && !isForm ? { "content-type": "application/json" } : undefined),
    });
    if (!res.ok) throw await toError(res);
    return (await res.json()) as T;
  }

  health(): Promise<HealthResponse> {
    return this.json(`${this.baseUrl}/v1/health`);
  }

  project(): Promise<ProjectInfo> {
    return this.json(this.projectPath());
  }

  listConversations(): Promise<Conversation[]> {
    return this.json<{ conversations: Conversation[] }>(this.projectPath("/conversations")).then((r) => r.conversations);
  }

  createConversation(title?: string): Promise<Conversation> {
    return this.json(this.projectPath("/conversations"), { method: "POST", body: JSON.stringify({ title }) });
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

  /** Single-shot answer (no streaming). */
  send(request: ChatRequest): Promise<ChatResponse> {
    return this.json(this.projectPath("/chat"), { method: "POST", body: JSON.stringify(request) });
  }

  /**
   * Streamed answer. Resolves when the stream ends. Abort with `signal`: the promise then resolves with
   * finishReason "cancelled" and the text received so far.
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
    try {
      res = await this.fetchImpl(this.projectPath("/chat/stream"), {
        method: "POST",
        headers: await this.headers({ "content-type": "application/json", accept: "text/event-stream" }),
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
