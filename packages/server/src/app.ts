/** Fastify application for the v2 protocol (and legacy 1.x compatibility routes). See packages/chatbot/src/protocol. */
import { randomUUID } from "node:crypto";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import {
  PROTOCOL_VERSION,
  USER_HEADER,
  formatSSE,
  type ChatRequest,
  type ChatResponse,
  type HealthResponse,
  type StreamEvent,
} from "@triple-h/chatbot/protocol";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { DEFAULT_ALLOWED_TYPES, extractText, safeDisplayName, type AttachmentStorage } from "./attachments/index.js";
import { ChatError, ChatService } from "./chat-service.js";
import { SERVER_VERSION, resolveSecret, type ServerConfig } from "./config.js";
import { publicProjectInfo, type ProjectConfig, type ProjectRegistry } from "./projects.js";
import type { ChatProvider, PromptMessage } from "./providers/index.js";
import { BuiltinRetriever, HttpRetriever } from "./rag/index.js";
import { publicAttachment } from "./storage/memory.js";
import type { Storage } from "./storage/types.js";

export interface AppDeps {
  config: Pick<ServerConfig, "maxAttachmentBytes" | "logLevel">;
  projects: ProjectRegistry;
  storage: Storage;
  attachments: AttachmentStorage;
  /** Tests inject providers here; production builds them from projects.json. */
  providerFor?: (project: ProjectConfig) => ChatProvider;
  logger?: boolean;
}

const USER_ID = /^[\w.@:+-]{1,128}$/;
const PROJECT_PATH = /^\/v1\/projects\/([^/?#]+)/;

declare module "fastify" {
  interface FastifyRequest {
    project?: ProjectConfig;
    userId: string;
  }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logger === false ? false : { level: deps.config.logLevel, redact: ["req.headers.authorization", "req.headers.cookie"] },
    bodyLimit: 1024 * 1024,
  });
  const persistence = deps.storage.conversations.persistence;
  const builtin = new BuiltinRetriever(deps.storage.knowledge);
  const chat = new ChatService({
    conversations: deps.storage.conversations,
    retrievers: { builtin, http: new HttpRetriever() },
    providerFor: deps.providerFor,
    log: app.log,
  });
  const limiter = new RateLimiter();

  app.decorateRequest("userId", "anonymous");

  // --- origin policy: browsers may only call from a project's allowed origins -------------------------------------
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
        methods: ["GET", "POST", "DELETE", "OPTIONS"],
        allowedHeaders: ["content-type", "authorization", USER_HEADER, "accept"],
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

  // --- project + user resolution -------------------------------------------------------------------------------------
  const withProject = async (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => {
    const project = deps.projects.get(req.params.projectId);
    if (!project) return sendError(reply, 404, "project_not_found", "Unknown project.");
    if (project.auth?.kind === "bearer") {
      const tokens = (resolveSecret(project.auth.tokens) ?? "").split(",").map((t) => t.trim()).filter(Boolean);
      const given = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1];
      if (!given || !tokens.includes(given)) return sendError(reply, 401, "unauthorized", "A valid bearer token is required for this project.");
    }
    const user = req.headers[USER_HEADER];
    if (typeof user === "string" && user) {
      if (!USER_ID.test(user)) return sendError(reply, 400, "invalid_user", `${USER_HEADER} has invalid characters.`);
      req.userId = user;
    }
    if (!limiter.allow(`${req.ip}|${project.id}`, project.rateLimitPerMinute ?? 60)) {
      return sendError(reply, 429, "rate_limited", "Too many requests. Try again in a minute.", true);
    }
    req.project = project;
  };

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ChatError) return sendError(reply, err.status, err.code, err.message, err.retryable);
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
  }));

  type P = { Params: { projectId: string } };
  app.get<P>("/v1/projects/:projectId", { preHandler: withProject }, async (req) => publicProjectInfo(req.project!, persistence));

  app.get<P>("/v1/projects/:projectId/conversations", { preHandler: withProject }, async (req) => ({
    conversations: await deps.storage.conversations.listConversations(req.project!.id, req.userId),
  }));

  app.post<P & { Body: { title?: string } }>("/v1/projects/:projectId/conversations", { preHandler: withProject }, async (req, reply) => {
    const title = typeof req.body?.title === "string" ? req.body.title.slice(0, 120) : "";
    reply.code(201);
    return deps.storage.conversations.createConversation(req.project!.id, req.userId, title);
  });

  app.get<{ Params: { projectId: string; conversationId: string } }>(
    "/v1/projects/:projectId/conversations/:conversationId/messages",
    { preHandler: withProject },
    async (req, reply) => {
      const c = await deps.storage.conversations.getConversation(req.project!.id, req.userId, req.params.conversationId);
      if (!c) return sendError(reply, 404, "conversation_not_found", "This conversation does not exist for this user.");
      return { messages: await deps.storage.conversations.listMessages(c.id) };
    },
  );

  app.post<P & { Body: ChatRequest }>("/v1/projects/:projectId/chat", { preHandler: withProject }, async (req): Promise<ChatResponse> => {
    const controller = new AbortController();
    req.raw.on("close", () => req.raw.destroyed && controller.abort());
    let error: StreamEvent | null = null;
    const r = await chat.run(req.project!, req.userId, req.body ?? ({} as ChatRequest), (e) => {
      if (e.event === "error") error = e;
    }, controller.signal);
    if (error) {
      const e = (error as Extract<StreamEvent, { event: "error" }>).data;
      throw new ChatError(502, e.code, e.message, e.retryable);
    }
    return {
      conversationId: r.conversationId,
      message: { id: r.messageId, conversationId: r.conversationId, role: "assistant", content: r.text, citations: r.citations.length ? r.citations : undefined, createdAt: new Date().toISOString(), status: r.status },
      actions: r.actions.length ? r.actions : undefined,
    };
  });

  app.post<P & { Body: ChatRequest }>("/v1/projects/:projectId/chat/stream", { preHandler: withProject }, async (req, reply) => {
    const controller = new AbortController();
    let finished = false;
    reply.raw.on("close", () => {
      if (!finished) controller.abort();
    });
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
      if (!reply.raw.writableEnded) reply.raw.write(formatSSE(e));
    };
    try {
      await chat.run(req.project!, req.userId, body, send, controller.signal);
    } catch (e) {
      const ce = e instanceof ChatError ? e : null;
      if (!ce) app.log.error({ err: e }, "stream failed");
      send({ event: "error", data: { code: ce?.code ?? "internal", message: ce?.message ?? "Something went wrong on the server.", retryable: ce ? ce.retryable : true } });
    } finally {
      finished = true;
      reply.raw.end();
    }
  });

  app.post<P>("/v1/projects/:projectId/attachments", { preHandler: withProject }, async (req, reply) => {
    const project = req.project!;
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
    const storageKey = `${project.id}/${id}`;
    await deps.attachments.put(storageKey, bytes);
    const extractedText = extractText(contentType, name, bytes);
    const stored = { id, projectId: project.id, userId: req.userId, name, contentType, sizeBytes: bytes.length, storageKey, extractedText, textExtracted: !!extractedText };
    await deps.storage.conversations.saveAttachment(stored);
    reply.code(201);
    return publicAttachment(stored);
  });

  app.post<P & { Body: { sourceId?: string; title?: string; text?: string; url?: string } }>(
    "/v1/projects/:projectId/documents",
    { preHandler: withProject },
    async (req, reply) => {
      const project = req.project!;
      if (project.rag.kind !== "builtin") return sendError(reply, 400, "builtin_rag_disabled", "This project does not use the built-in knowledge store.");
      if (req.headers.origin && !project.allowBrowserIngest) {
        return sendError(reply, 403, "browser_ingest_disabled", "Documents can only be added server-to-server for this project.");
      }
      const { title, text, url } = req.body ?? {};
      if (typeof title !== "string" || !title.trim() || typeof text !== "string" || !text.trim()) return sendError(reply, 400, "invalid_document", "title and text are required.");
      if (text.length > 200_000) return sendError(reply, 413, "document_too_large", "text is longer than 200,000 characters; split it.");
      const sourceId = typeof req.body.sourceId === "string" && req.body.sourceId ? req.body.sourceId.slice(0, 200) : randomUUID();
      const r = await builtin.ingest(project, { sourceId, title: title.slice(0, 300), text, url: typeof url === "string" ? url : undefined });
      reply.code(201);
      return { ...r, sourceId };
    },
  );

  app.post<P & { Body: { query?: string } }>("/v1/projects/:projectId/search", { preHandler: withProject }, async (req, reply) => {
    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query) return sendError(reply, 400, "empty_query", "query is empty.");
    return { results: await chat.retrieve(req.project!, query.slice(0, 2000), new AbortController().signal) };
  });

  // --- legacy 1.x compatibility (stateless; agentId = projectId) ---------------------------------------------------
  app.get("/chatbot/version", async () => ({ version: SERVER_VERSION, protocol: "1.x-compat", v2: PROTOCOL_VERSION }));

  type LegacyBody = { Body: { query?: string; language?: string; agentId?: string; history?: { role: string; text: string }[] } };
  const legacyProject = (req: FastifyRequest<LegacyBody>, reply: FastifyReply): ProjectConfig | null => {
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
    if (project.auth?.kind === "bearer") {
      sendError(reply, 401, "unauthorized", "Legacy routes are not available for projects that require a token.");
      return null;
    }
    return project;
  };
  const legacyHistory = (h: LegacyBody["Body"]["history"]): PromptMessage[] =>
    (Array.isArray(h) ? h : []).filter((t) => t && typeof t.text === "string").map((t) => ({ role: t.role === "assistant" ? "assistant" : "user", content: t.text }));

  app.post<LegacyBody>("/chatbot/talk", async (req, reply) => {
    const project = legacyProject(req, reply);
    if (!project) return reply;
    const controller = new AbortController();
    const r = await chat.runStateless(project, String(req.body?.query ?? ""), legacyHistory(req.body?.history), req.body?.language, controller.signal);
    if (r.status === "error") throw new ChatError(502, "provider_failed", "The model service could not answer right now.", true);
    const action = r.actions.find((a) => a.type !== "suggest_replies");
    return { reply: r.text, language: r.language, source: r.citations.length ? "knowledge" : "llm", action };
  });

  app.post<LegacyBody>("/chatbot/talk/stream", async (req, reply) => {
    const project = legacyProject(req, reply);
    if (!project) return reply;
    const controller = new AbortController();
    let finished = false;
    reply.raw.on("close", () => !finished && controller.abort());
    reply.hijack();
    reply.raw.writeHead(200, { ...(reply.getHeaders() as Record<string, string>), "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    const write = (obj: unknown) => !reply.raw.writableEnded && reply.raw.write(`data: ${JSON.stringify(obj)}\n\n`);
    try {
      const r = await chat.runStateless(project, String(req.body?.query ?? ""), legacyHistory(req.body?.history), req.body?.language, controller.signal, (delta) =>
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
