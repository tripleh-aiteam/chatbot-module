/** Fastify application for the v2 protocol (and legacy 1.x compatibility routes). See docs/PROTOCOL.md and @triple-h/chatbot/protocol. */
import { randomUUID } from "node:crypto";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import {
  PROTOCOL_VERSION,
  USER_HEADER,
  formatSSE,
  type ChatRequest,
  type ChatAction,
  type ChatResponse,
  type ConversationEvent,
  type Citation,
  type QueueItem,
  type HealthResponse,
  type StreamEvent,
  type UsageReport,
} from "@triple-h/chatbot/protocol";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { DEFAULT_ALLOWED_TYPES, MAX_EXTRACTED_CHARS, contentMismatch, readAttachment, safeDisplayName, type AttachmentStorage, type ReadResult } from "./attachments/index.js";
import { httpOcr } from "./attachments/ocr.js";
import { assertAuthPolicy, AuthError, Authenticator, type AuthPolicy } from "./auth/index.js";
import { toIdentity, type Principal } from "./auth/types.js";
import { ChatError, ChatService, ownerOf, titleFrom, utcDay, validateMessage } from "./chat-service.js";
import { SERVER_VERSION, type ServerConfig } from "./config.js";
import { publicProjectInfo, type ProjectConfig, type ProjectRegistry, type ProviderConfig } from "./projects.js";
import type { ChatProvider, PromptMessage } from "./providers/index.js";
import { BuiltinRetriever, EmbedderRegistry, HttpRetriever } from "./rag/index.js";
import { KnowledgeError, KnowledgeService, validDate } from "./rag/knowledge.js";
import { publicAttachment } from "./storage/memory.js";
import type { Storage } from "./storage/types.js";
import { visibleMessages } from "./lifecycle/export.js";
import { registerLifecycleRoutes } from "./lifecycle/routes.js";
import { CleanupWorker, LifecycleService, RetentionScheduler, RetentionService, resolveLifecycleOptions, type LifecycleOptions } from "./lifecycle/service.js";
import { FaultInjectingAttachmentStorage } from "./lifecycle/faults.js";
import { LifecycleError } from "./lifecycle/types.js";
import { QueueEvents } from "./queue/events.js";
import { registerQueueRoutes } from "./queue/routes.js";
import { cleanTitle, registerConversationRoutes } from "./conversations/routes.js";
import { registerActionRoutes } from "./actions/routes.js";
import { registerVoiceRoutes } from "./voice/routes.js";
import type { Transcriber } from "./voice/transcribers.js";
import { QueueService, type QueueServiceOptions } from "./queue/service.js";
import { QueueError } from "./queue/types.js";
import { QueueWorker, type WorkerOptions } from "./queue/worker.js";

export interface AppDeps {
  config: Pick<ServerConfig, "maxAttachmentBytes" | "logLevel"> & Partial<AuthPolicy>;
  projects: ProjectRegistry;
  storage: Storage;
  attachments: AttachmentStorage;
  /** Tests inject providers here; production builds them from projects.json. */
  providerFor?: (project: ProjectConfig) => ChatProvider;
  /** Builds each provider of a project's chain (2.7; tests use fakes). */
  providerForConfig?: (config: ProviderConfig, project: ProjectConfig) => ChatProvider;
  /** Tests replace the transcription service (2.9). */
  transcriberFor?: (project: ProjectConfig) => Transcriber;
  logger?: boolean;
  /** Queue worker and authorization-window settings (tests shorten leases; see queue/worker.ts). */
  queue?: WorkerOptions & QueueServiceOptions & { autoStart?: boolean };
  /** Export limits, clean-up worker and retention schedule (tests shorten them; see lifecycle/service.ts). */
  lifecycle?: LifecycleOptions;
}

const PROJECT_PATH = /^\/v1\/projects\/([^/?#]+)/;

declare module "fastify" {
  interface FastifyRequest {
    project?: ProjectConfig;
    principal?: Principal;
  }
  interface FastifyInstance {
    /** The message queue (tests drive its worker directly). */
    queue: QueueService;
    /** Data lifecycle services (tests drive the clean-up worker and retention directly). */
    lifecycle: { service: LifecycleService; cleanup: CleanupWorker; retention: RetentionService; scheduler: RetentionScheduler; faults?: FaultInjectingAttachmentStorage };
  }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const policy: AuthPolicy = { environment: deps.config.environment ?? "production", allowDemoAuth: deps.config.allowDemoAuth ?? false };
  // Fail closed before listening: a project whose identity cannot be established safely stops the start.
  assertAuthPolicy(deps.projects, policy);
  const authenticator = new Authenticator(policy);

  const app = Fastify({
    logger:
      deps.logger === false
        ? false
        : { level: deps.config.logLevel, redact: ["req.headers.authorization", "req.headers.cookie", `req.headers["${USER_HEADER}"]`, 'req.headers["x-chatbot-on-behalf-of"]'] },
    bodyLimit: 1024 * 1024,
  });
  const persistence = deps.storage.conversations.persistence;
  const embedders = new EmbedderRegistry();
  const knowledge = new KnowledgeService(deps.storage.knowledge, embedders);
  const http = new HttpRetriever();
  const chat = new ChatService({
    conversations: deps.storage.conversations,
    knowledge: deps.storage.knowledge,
    retrievers: { builtin: new BuiltinRetriever(deps.storage.knowledge, embedders), http },
    providerFor: deps.providerFor,
    providerForConfig: deps.providerForConfig,
    usage: deps.storage.usage,
    log: app.log,
  });
  const queueEvents = new QueueEvents();
  const worker = new QueueWorker({ store: deps.storage.queue, chat, projects: deps.projects, conversations: deps.storage.conversations, events: queueEvents, log: app.log }, deps.queue);
  const queue = new QueueService(deps.storage.queue, worker, queueEvents, deps.storage.conversations, deps.queue);
  app.decorate("queue", queue);
  if (deps.queue?.autoStart !== false) app.addHook("onReady", () => worker.start());
  // graceful shutdown: running answers are cut, kept, and marked "interrupted" (the owner decides to retry or skip)
  app.addHook("onClose", () => worker.shutdown());

  // --- data lifecycle: export, deletion, file clean-up, retention --------------------------------------------------------
  const lifecycleOpts = resolveLifecycleOptions(deps.lifecycle);
  // development-only simulated clean-up failures (the review page); never wraps storage in production
  const devControls = policy.environment === "development" && deps.projects.all().some((p) => p.devLifecycleControls);
  const faults = devControls ? new FaultInjectingAttachmentStorage(deps.attachments) : undefined;
  const files = faults ?? deps.attachments;
  const cleanup = new CleanupWorker(deps.storage.lifecycle, files, () => deps.projects.ids(), app.log, lifecycleOpts);
  const lifecycle = new LifecycleService({
    store: deps.storage.lifecycle,
    conversations: deps.storage.conversations,
    knowledge: deps.storage.knowledge,
    worker,
    events: queueEvents,
    cleanup,
    log: app.log,
    opts: lifecycleOpts,
  });
  const retention = new RetentionService(deps.storage.lifecycle, lifecycleOpts, app.log, (cid) => lifecycle.afterDelete(cid));
  const scheduler = new RetentionScheduler(retention, deps.projects, app.log, lifecycleOpts.retentionIntervalMs, () => cleanup.kick());
  app.decorate("lifecycle", { service: lifecycle, cleanup, retention, scheduler, faults });
  if (lifecycleOpts.autoStart) {
    app.addHook("onReady", async () => {
      cleanup.start();
      scheduler.start();
    });
  }
  app.addHook("onClose", async () => {
    scheduler.stop();
    await cleanup.stop();
  });
  const limiter = new RateLimiter();
  const demoProjects = deps.projects.all().filter((p) => p.auth.kind === "demo").map((p) => p.id);

  // --- origin policy: browsers may only call from a project's allowed origins (this is NOT authentication) ----------
  const originAllowed = (req: FastifyRequest, origin: string): boolean => {
    const m = PROJECT_PATH.exec(req.url);
    if (m) return deps.projects.get(decodeURIComponent(m[1]))?.allowedOrigins.includes(origin) ?? false;
    return deps.projects.anyOriginAllowed(origin);
  };
  await app.register(cors, {
    hook: "onRequest",
    delegator: (req, cb) => {
      const origin = req.headers.origin;
      cb(null, {
        origin: !!origin && originAllowed(req as FastifyRequest, origin),
        methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        // delegation headers are deliberately absent: browsers cannot send them cross-origin
        allowedHeaders: ["content-type", "authorization", USER_HEADER, "accept", "x-audio-duration-ms"],
        exposedHeaders: ["www-authenticate", "content-disposition"],
        maxAge: 600,
      });
    },
  });
  // CORS alone does not stop "simple" cross-site requests (for example a multipart upload) from running. Refuse them.
  app.addHook("onRequest", async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && req.method !== "OPTIONS" && !originAllowed(req, origin)) {
      return sendError(reply, 403, "origin_not_allowed", "This origin is not allowed for this project.");
    }
  });

  await app.register(multipart, { limits: { fileSize: deps.config.maxAttachmentBytes, files: 1, fields: 5 } });

  // --- project + verified identity ---------------------------------------------------------------------------------
  const authenticate = async (req: FastifyRequest, reply: FastifyReply, project: ProjectConfig): Promise<Principal | null> => {
    // rate limit first (per client + project) so credential guessing is throttled too
    if (!limiter.allow(`${req.ip}|${project.id}`, project.rateLimitPerMinute ?? 60)) {
      sendError(reply, 429, "rate_limited", "Too many requests. Try again in a minute.", true);
      return null;
    }
    try {
      return await authenticator.authenticate(project, req.headers);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      req.log.info({ project: project.id, code: e.code, reason: e.reason }, "authentication refused");
      if (e.status === 401) reply.header("www-authenticate", `Bearer realm="chatbot", error="invalid_token"`);
      sendError(reply, e.status, e.code, e.message, e.status === 503);
      return null;
    }
  };

  /** preHandler: project must exist; caller must be verified for it. */
  const withPrincipal = async (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => {
    const project = deps.projects.get(req.params.projectId);
    if (!project) return sendError(reply, 404, "project_not_found", "Unknown project.");
    const principal = await authenticate(req, reply, project);
    if (!principal) return reply;
    req.project = project;
    req.principal = principal;
  };

  /** preHandler for public project info: no identity needed (it holds no protected data). */
  const withProjectOnly = async (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => {
    const project = deps.projects.get(req.params.projectId);
    if (!project) return sendError(reply, 404, "project_not_found", "Unknown project.");
    if (!limiter.allow(`${req.ip}|${project.id}`, project.rateLimitPerMinute ?? 60)) {
      return sendError(reply, 429, "rate_limited", "Too many requests. Try again in a minute.", true);
    }
    req.project = project;
  };

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ChatError) return sendError(reply, err.status, err.code, err.message, err.retryable);
    if (err instanceof QueueError) {
      return reply.code(err.status).type("application/json").send({ error: { code: err.code, message: err.message, retryable: false, item: err.item } });
    }
    if (err instanceof KnowledgeError) return sendError(reply, err.status, err.code, err.message);
    if (err instanceof LifecycleError) return sendError(reply, err.status, err.code, err.message);
    const e = err as { statusCode?: number; code?: string; message?: string };
    const status = e.statusCode ?? 500;
    if (status < 500) return sendError(reply, status, e.code?.toLowerCase() ?? "bad_request", e.message ?? "Bad request.");
    app.log.error({ err }, "unhandled error");
    return sendError(reply, 500, "internal", "Something went wrong on the server.", true);
  });

  // --- v2 routes ---------------------------------------------------------------------------------------------------
  app.get("/v1/health", async (): Promise<HealthResponse> => ({
    status: "ok",
    version: SERVER_VERSION,
    protocol: PROTOCOL_VERSION,
    persistence,
    projects: deps.projects.ids(),
    auth: { environment: policy.environment, demoProjects },
  }));

  type P = { Params: { projectId: string } };
  app.get<P>("/v1/projects/:projectId", { preHandler: withProjectOnly }, async (req) => publicProjectInfo(req.project!, persistence));

  app.get<P>("/v1/projects/:projectId/me", { preHandler: withPrincipal }, async (req) => toIdentity(req.principal!));

  // The caller's own token use today and the budget that applies (2.7). Never another user's numbers.
  app.get<P>("/v1/projects/:projectId/me/usage", { preHandler: withPrincipal }, async (req): Promise<UsageReport> => {
    const p = req.principal!;
    const day = utcDay();
    const t = await deps.storage.usage.totals({ tenantId: p.tenantId, projectId: req.project!.id, day, subject: p.subject });
    const limit = req.project!.budget?.dailyTokensPerUser;
    return {
      day,
      user: { requests: t.requests, inputTokens: t.inputTokens, outputTokens: t.outputTokens, audioSeconds: Math.round(t.audioMs / 1000) },
      budget: limit === undefined ? {} : { dailyTokensPerUser: limit, remainingForUser: Math.max(0, limit - t.inputTokens - t.outputTokens) },
    };
  });


  app.post<P & { Body: { title?: string; clientRequestId?: string } }>("/v1/projects/:projectId/conversations", { preHandler: withPrincipal }, async (req, reply) => {
    const title = cleanTitle(req.body?.title);
    const key = req.body?.clientRequestId;
    if (key !== undefined && (typeof key !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(key))) return sendError(reply, 400, "invalid_request_id", "clientRequestId: 1-100 letters, digits or . _ : -");
    reply.code(201);
    return deps.storage.conversations.createConversation(ownerOf(req.principal!), title, key);
  });

  registerQueueRoutes(app, withPrincipal, queue);
  registerConversationRoutes(app, withPrincipal, { conversations: deps.storage.conversations, queue });
  registerActionRoutes(app, withPrincipal, { conversations: deps.storage.conversations, log: app.log });
  registerVoiceRoutes(app, withPrincipal, { usage: deps.storage.usage, log: app.log, transcriberFor: deps.transcriberFor });
  registerLifecycleRoutes(app, withPrincipal, { service: lifecycle, retention, cleanup, store: deps.storage.lifecycle, faults, devControls });

  app.get<{ Params: { projectId: string; conversationId: string } }>(
    "/v1/projects/:projectId/conversations/:conversationId/messages",
    { preHandler: withPrincipal },
    async (req, reply) => {
      const principal = req.principal!;
      const c = await deps.storage.conversations.getConversation(ownerOf(principal), req.params.conversationId);
      if (!c) return sendError(reply, 404, "conversation_not_found", "This conversation does not exist for this user.");
      // stored text as stored; snippets of sources the user can no longer open are removed (lifecycle/export.ts)
      return { messages: await visibleMessages(deps.storage.knowledge, principal, await deps.storage.conversations.listMessages(c.id)) };
    },
  );

  /**
   * One turn through the queue, for the single-request routes (/chat and /chat/stream): submit, then follow THIS item
   * until it ends. The server owns the answer: closing the request does not stop it (POST …/queue/stop does).
   * A paused conversation is refused (409 conversation_paused) instead of waiting for a Resume that may never come.
   */
  async function directTurn(project: ProjectConfig, principal: Principal, body: ChatRequest, emit: (e: StreamEvent) => void) {
    const message = validateMessage(body);
    let cid: string;
    if (body.conversationId) {
      await queue.requireConversation(principal, body.conversationId);
      cid = body.conversationId;
      const s = await queue.snapshot(project, principal, cid);
      if (s.state === "paused") throw new ChatError(409, "conversation_paused", s.pauseMessage ?? "This conversation's queue is paused. Resume it first.");
    } else {
      // a retried request with the same clientSubmissionId reuses the conversation its first attempt created
      const key = typeof body.clientSubmissionId === "string" ? `turn:${body.clientSubmissionId}`.slice(0, 100) : undefined;
      cid = (await deps.storage.conversations.createConversation(ownerOf(principal), titleFrom(message), key)).id;
    }
    const provider = chat.provider(project);
    let item: QueueItem | undefined;
    let runId: string | undefined;
    let messageId = "";
    let userMessageId = "";
    let sent = 0;
    let citations: Citation[] = [];
    const actions: ChatAction[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const onEvent = (e: ConversationEvent) => {
      if (!item) return;
      if (e.event === "run.started" && e.data.itemId === item.id) {
        runId = e.data.runId;
        messageId = e.data.messageId;
        userMessageId = e.data.userMessageId;
        sent = 0;
        emit({ event: "start", data: { conversationId: cid, userMessageId, messageId, provider: provider.kind, model: provider.model } });
        return;
      }
      if (!runId || !("runId" in e.data) || e.data.runId !== runId) return;
      if (e.event === "run.token" && e.data.offset === sent) {
        sent += e.data.delta.length;
        emit({ event: "token", data: { delta: e.data.delta } });
      } else if (e.event === "run.citations") {
        citations = e.data.citations;
        emit({ event: "citations", data: { citations } });
      } else if (e.event === "run.action") {
        actions.push(e.data.action);
        emit({ event: "action", data: { action: e.data.action } });
      } else if (e.event === "run.finished") resolveDone();
    };
    const check = async () => {
      if (!item) return;
      const cur = await queue.getItem(principal, cid, item.id);
      if (!cur || !["queued", "running"].includes(cur.state)) return resolveDone();
      if (cur.state === "queued" && (await queue.snapshot(project, principal, cid)).state === "paused") resolveDone();
    };
    const pendingEvents: ConversationEvent[] = [];
    const unsubscribe = queueEvents.subscribe(cid, (m) => {
      if (m.type === "deleted") resolveDone();
      else if (m.type === "changed") void check();
      else if (!item) pendingEvents.push(m.event);
      else onEvent(m.event);
    });
    try {
      const res = await queue.submit(project, principal, cid, body as never, { generateId: true });
      item = res.item;
      emit({ event: "queued", data: { conversationId: cid, itemId: item.id, position: item.position, clientSubmissionId: item.clientSubmissionId, created: res.created } });
      for (const e of pendingEvents.splice(0)) onEvent(e);
      await check();
      await done;
      const final = await queue.getItem(principal, cid, item.id);
      if (!final) throw new ChatError(404, "conversation_deleted", "This conversation was deleted while it was being answered.");
      // reconcile with what was saved (a run in another process, or a repeated submission of a finished item)
      const stored = final.answerMessageId ? (await deps.storage.conversations.listMessages(cid)).find((m) => m.id === final.answerMessageId) : undefined;
      if (stored && !runId) {
        messageId = stored.id;
        emit({ event: "start", data: { conversationId: cid, userMessageId: final.userMessageId ?? "", messageId, provider: provider.kind, model: provider.model } });
      }
      if (stored?.citations?.length && !citations.length) {
        citations = stored.citations;
        emit({ event: "citations", data: { citations } });
      }
      const text = stored?.content ?? "";
      if (text.length > sent) emit({ event: "token", data: { delta: text.slice(sent) } });
      return { conversationId: cid, item: final, messageId, text, citations, actions, answeredBy: stored?.answeredBy };
    } finally {
      unsubscribe();
    }
  }

  const turnError = (item: QueueItem): ChatError | null => {
    if (item.state === "queued") return new ChatError(409, "conversation_paused", "The conversation's queue is paused, so this message is waiting. Resume the queue to continue.");
    if (item.state === "failed" || item.state === "interrupted") {
      // a used-up daily budget is not a passing fault: 429, and retrying today will not help
      if (item.error?.code === "budget_exceeded") return new ChatError(429, "budget_exceeded", item.error.message, false);
      return new ChatError(item.error?.code === "knowledge_unavailable" ? 503 : 502, item.error?.code ?? "failed", item.error?.message ?? "The answer failed.", true);
    }
    return null;
  };

  app.post<P & { Body: ChatRequest }>("/v1/projects/:projectId/chat", { preHandler: withPrincipal }, async (req): Promise<ChatResponse> => {
    const r = await directTurn(req.project!, req.principal!, req.body ?? ({} as ChatRequest), () => undefined);
    const err = turnError(r.item);
    if (err) throw err;
    const status = r.item.state === "completed" ? "complete" : "cancelled";
    return {
      conversationId: r.conversationId,
      message: { id: r.messageId, conversationId: r.conversationId, role: "assistant", content: r.text, citations: r.citations.length ? r.citations : undefined, createdAt: new Date().toISOString(), status, answeredBy: r.answeredBy },
      actions: r.actions.length ? r.actions : undefined,
    };
  });

  app.post<P & { Body: ChatRequest }>("/v1/projects/:projectId/chat/stream", { preHandler: withPrincipal }, async (req, reply) => {
    // validate before switching to a stream, so bad requests get a normal JSON error
    const body = req.body ?? ({} as ChatRequest);
    if (typeof body.message !== "string" || !body.message.trim()) return sendError(reply, 400, "empty_message", "message is empty.");

    reply.hijack();
    reply.raw.writeHead(200, {
      ...(reply.getHeaders() as Record<string, string>),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    reply.raw.write(": stream open\n\n");
    const send = (e: StreamEvent) => {
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(formatSSE(e));
    };
    try {
      const r = await directTurn(req.project!, req.principal!, body, send);
      const err = turnError(r.item);
      if (err) send({ event: "error", data: { code: err.code, message: err.message, retryable: err.retryable } });
      else send({ event: "done", data: { messageId: r.messageId, finishReason: r.item.state === "completed" ? "stop" : "cancelled" } });
    } catch (e) {
      const ce = e instanceof ChatError ? e : e instanceof QueueError ? new ChatError(e.status, e.code, e.message) : null;
      if (!ce) app.log.error({ err: e }, "stream failed");
      send({ event: "error", data: { code: ce?.code ?? "internal", message: ce?.message ?? "Something went wrong on the server.", retryable: ce ? ce.retryable : true } });
    } finally {
      reply.raw.end();
    }
  });

  /** Reads a file with the project's limits and OCR service. Logs the outcome (never the text). */
  const readFor = async (project: ProjectConfig, contentType: string, name: string, bytes: Buffer, maxChars: number): Promise<ReadResult> => {
    const cfg = project.attachments;
    const result = await readAttachment(contentType, name, bytes, { maxChars, ocr: cfg?.ocr ? httpOcr(cfg.ocr) : undefined, pdf: cfg?.pdf });
    const r = result.reading;
    if (r.status !== "read" || r.ocr) app.log.info({ project: project.id, format: r.format, status: r.status, reason: r.reason, ocr: r.ocr }, "attachment reading");
    return result;
  };

  app.post<P>("/v1/projects/:projectId/attachments", { preHandler: withPrincipal }, async (req, reply) => {
    const project = req.project!;
    const principal = req.principal!;
    if (!project.attachments?.enabled) return sendError(reply, 400, "attachments_disabled", "This project does not accept attachments.");
    if (!req.isMultipart()) return sendError(reply, 415, "multipart_required", "Send the file as multipart/form-data in the field \"file\".");
    const file = await req.file();
    if (!file) return sendError(reply, 400, "file_missing", "No file was sent.");
    const contentType = (file.mimetype || "application/octet-stream").toLowerCase();
    const allowed = project.attachments.allowedTypes ?? DEFAULT_ALLOWED_TYPES;
    if (!allowed.includes(contentType.split(";")[0])) {
      file.file.resume();
      return sendError(reply, 415, "type_not_allowed", `Files of type ${contentType} are not accepted here.`);
    }
    const bytes = await file.toBuffer(); // throws 413 when larger than the limit
    const id = randomUUID();
    const name = safeDisplayName(file.filename || "file");
    const mismatch = contentMismatch(contentType, name, bytes);
    if (mismatch) return sendError(reply, 415, "type_mismatch", `This file is not a valid ${contentType.split(";")[0]}: ${mismatch}.`);
    const read = await readFor(project, contentType, name, bytes, project.attachments.maxChars ?? MAX_EXTRACTED_CHARS);
    const storageKey = `${project.id}/${id}`;
    await deps.attachments.put(storageKey, bytes);
    const extractedText = read.text;
    const stored = {
      id,
      tenantId: principal.tenantId,
      projectId: project.id,
      userId: principal.subject,
      name,
      contentType,
      sizeBytes: bytes.length,
      storageKey,
      extractedText,
      textExtracted: !!extractedText,
      reading: read.reading,
    };
    await deps.storage.conversations.saveAttachment(stored);
    reply.code(201);
    return publicAttachment(stored);
  });

  // --- knowledge (built-in store) -------------------------------------------------------------------------------------
  const builtinOnly = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (req.project!.rag.kind !== "builtin") {
      sendError(reply, 400, "builtin_rag_disabled", "This project does not use the built-in knowledge store.");
      return false;
    }
    return true;
  };
  const browserManagementAllowed = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (req.headers.origin && !req.project!.allowBrowserIngest) {
      sendError(reply, 403, "browser_ingest_disabled", "Documents can only be managed server-to-server for this project.");
      return false;
    }
    return true;
  };

  type DocBody = { sourceId?: string; title?: string; text?: string; attachmentId?: unknown; url?: string; effectiveAt?: unknown; visibility?: unknown; users?: unknown; groups?: unknown };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  app.post<P & { Body: DocBody }>("/v1/projects/:projectId/documents", { preHandler: withPrincipal }, async (req, reply) => {
    if (!builtinOnly(req, reply) || !browserManagementAllowed(req, reply)) return reply;
    const { url } = req.body ?? {};
    let { title, text } = req.body ?? {};
    const attachmentId = req.body?.attachmentId;
    if (attachmentId !== undefined) {
      // Knowledge from a file the caller uploaded (2.6): read again from the stored bytes, with the document limit.
      if (text !== undefined) return sendError(reply, 400, "invalid_document", "Send either text or attachmentId, not both.");
      if (typeof attachmentId !== "string" || !UUID.test(attachmentId)) return sendError(reply, 400, "invalid_document", "attachmentId must be an attachment id.");
      const [att] = await deps.storage.conversations.getAttachments(ownerOf(req.principal!), [attachmentId]);
      if (!att) return sendError(reply, 404, "attachment_not_found", "No attachment with this id was uploaded by you in this project.");
      const read = await readFor(req.project!, att.contentType, att.name, await deps.attachments.get(att.storageKey), 200_000);
      if (!read.text) {
        return sendError(reply, 422, "attachment_not_readable", `No text could be read from this file (${read.reading.reason ?? read.reading.status}).`);
      }
      if (read.reading.truncated) return sendError(reply, 413, "document_too_large", "The file's text is longer than 200,000 characters or pages; split it.");
      text = read.text;
      if (title === undefined) title = att.name;
    }
    if (typeof title !== "string" || !title.trim() || typeof text !== "string" || !text.trim()) return sendError(reply, 400, "invalid_document", "title and text (or attachmentId) are required.");
    if (text.length > 200_000) return sendError(reply, 413, "document_too_large", "text is longer than 200,000 characters; split it.");
    const effectiveAt = req.body.effectiveAt;
    if (effectiveAt !== undefined && !validDate(effectiveAt)) return sendError(reply, 400, "invalid_effective_at", "effectiveAt must be a date like 2026-01-31.");
    const sourceId = typeof req.body.sourceId === "string" && req.body.sourceId ? req.body.sourceId.slice(0, 200) : randomUUID();
    const access = req.body.visibility === undefined ? undefined : { visibility: req.body.visibility, users: req.body.users, groups: req.body.groups };
    const info = await knowledge.ingest(req.project!, req.principal!, { sourceId, title: title.slice(0, 300), text, url: typeof url === "string" ? url : undefined, effectiveAt: effectiveAt as string | undefined }, access);
    reply.code(201);
    return info;
  });

  app.get<P>("/v1/projects/:projectId/documents", { preHandler: withPrincipal }, async (req, reply) => {
    if (!builtinOnly(req, reply)) return reply;
    return { documents: await knowledge.list(req.project!, req.principal!) };
  });

  type DocP = { Params: { projectId: string; documentId: string } };
  app.get<DocP>("/v1/projects/:projectId/documents/:documentId", { preHandler: withPrincipal }, async (req, reply) => {
    if (!builtinOnly(req, reply)) return reply;
    return knowledge.open(req.project!, req.principal!, req.params.documentId);
  });

  app.patch<DocP & { Body: { visibility?: unknown; users?: unknown; groups?: unknown } }>(
    "/v1/projects/:projectId/documents/:documentId/access",
    { preHandler: withPrincipal },
    async (req, reply) => {
      if (!builtinOnly(req, reply) || !browserManagementAllowed(req, reply)) return reply;
      return knowledge.setAccess(req.project!, req.principal!, req.params.documentId, req.body ?? {});
    },
  );

  app.delete<DocP>("/v1/projects/:projectId/documents/:documentId", { preHandler: withPrincipal }, async (req, reply) => {
    if (!builtinOnly(req, reply) || !browserManagementAllowed(req, reply)) return reply;
    await knowledge.remove(req.project!, req.principal!, req.params.documentId);
    return reply.code(204).send();
  });

  app.post<P & { Body: { query?: string } }>("/v1/projects/:projectId/search", { preHandler: withPrincipal }, async (req, reply) => {
    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query) return sendError(reply, 400, "empty_query", "query is empty.");
    return { results: (await chat.retrieve(req.project!, req.principal!, query.slice(0, 2000), new AbortController().signal)).map((e) => e.citation) };
  });

  // --- legacy 1.x compatibility (stateless; agentId = projectId; same identity rules) ---------------------------------
  app.get("/chatbot/version", async () => ({ version: SERVER_VERSION, protocol: "1.x-compat", v2: PROTOCOL_VERSION }));

  type LegacyBody = { Body: { query?: string; language?: string; agentId?: string; history?: { role: string; text: string }[] } };
  const legacyProject = async (req: FastifyRequest<LegacyBody>, reply: FastifyReply): Promise<{ project: ProjectConfig; principal: Principal } | null> => {
    const project = deps.projects.get(String(req.body?.agentId ?? ""));
    if (!project) {
      sendError(reply, 404, "project_not_found", "Unknown agentId.");
      return null;
    }
    const origin = req.headers.origin;
    if (origin && !project.allowedOrigins.includes(origin)) {
      sendError(reply, 403, "origin_not_allowed", "This origin is not allowed for this project.");
      return null;
    }
    const principal = await authenticate(req, reply, project);
    return principal ? { project, principal } : null;
  };
  const legacyHistory = (h: LegacyBody["Body"]["history"]): PromptMessage[] =>
    (Array.isArray(h) ? h : []).filter((t) => t && typeof t.text === "string").map((t) => ({ role: t.role === "assistant" ? "assistant" : "user", content: t.text }));

  app.post<LegacyBody>("/chatbot/talk", async (req, reply) => {
    const ctx = await legacyProject(req, reply);
    if (!ctx) return reply;
    const controller = new AbortController();
    const r = await chat.runStateless(ctx.project, ctx.principal, String(req.body?.query ?? ""), legacyHistory(req.body?.history), req.body?.language, controller.signal);
    if (r.status === "error") throw new ChatError(502, "provider_failed", "The model service could not answer right now.", true);
    const action = r.actions.find((a) => a.type !== "suggest_replies");
    return { reply: r.text, language: r.language, source: r.citations.length ? "knowledge" : "llm", action };
  });

  app.post<LegacyBody>("/chatbot/talk/stream", async (req, reply) => {
    const ctx = await legacyProject(req, reply);
    if (!ctx) return reply;
    const controller = new AbortController();
    let finished = false;
    reply.raw.on("close", () => !finished && controller.abort());
    reply.hijack();
    reply.raw.writeHead(200, { ...(reply.getHeaders() as Record<string, string>), "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    const write = (obj: unknown) => !reply.raw.writableEnded && reply.raw.write(`data: ${JSON.stringify(obj)}\n\n`);
    try {
      const r = await chat.runStateless(ctx.project, ctx.principal, String(req.body?.query ?? ""), legacyHistory(req.body?.history), req.body?.language, controller.signal, (delta) =>
        write({ choices: [{ delta: { content: delta } }] }),
      );
      const action = r.actions.find((a) => a.type !== "suggest_replies");
      if (action) write({ action });
    } catch (e) {
      write({ error: e instanceof ChatError ? e.message : "Something went wrong on the server." });
    } finally {
      finished = true;
      if (!reply.raw.writableEnded) {
        reply.raw.write("data: [DONE]\n\n");
        reply.raw.end();
      }
    }
  });

  return app;
}

function sendError(reply: FastifyReply, status: number, code: string, message: string, retryable = false) {
  return reply.code(status).type("application/json").send({ error: { code, message, retryable } });
}

/** Fixed-window limiter per key (in process; put a shared limiter in front for multi-instance deployments). */
class RateLimiter {
  private windows = new Map<string, { start: number; count: number }>();

  allow(key: string, perMinute: number): boolean {
    const now = Date.now();
    const w = this.windows.get(key);
    if (!w || now - w.start >= 60_000) {
      this.windows.set(key, { start: now, count: 1 });
      if (this.windows.size > 10_000) this.prune(now);
      return true;
    }
    w.count++;
    return w.count <= perMinute;
  }

  private prune(now: number) {
    for (const [k, w] of this.windows) if (now - w.start >= 60_000) this.windows.delete(k);
  }
}
