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
  type Citation,
  type HealthResponse,
  type Message,
  type StreamEvent,
} from "@triple-h/chatbot/protocol";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { DEFAULT_ALLOWED_TYPES, extractText, safeDisplayName, type AttachmentStorage } from "./attachments/index.js";
import { assertAuthPolicy, AuthError, Authenticator, type AuthPolicy } from "./auth/index.js";
import { readerOf } from "./auth/permissions.js";
import { toIdentity, type Principal } from "./auth/types.js";
import { ChatError, ChatService, ownerOf } from "./chat-service.js";
import { SERVER_VERSION, type ServerConfig } from "./config.js";
import { publicProjectInfo, type ProjectConfig, type ProjectRegistry } from "./projects.js";
import type { ChatProvider, PromptMessage } from "./providers/index.js";
import { BuiltinRetriever, EmbedderRegistry, HttpRetriever } from "./rag/index.js";
import { KnowledgeError, KnowledgeService } from "./rag/knowledge.js";
import { publicAttachment, publicMessage } from "./storage/memory.js";
import type { Storage, StoredMessage } from "./storage/types.js";

export interface AppDeps {
  config: Pick<ServerConfig, "maxAttachmentBytes" | "logLevel"> & Partial<AuthPolicy>;
  projects: ProjectRegistry;
  storage: Storage;
  attachments: AttachmentStorage;
  /** Tests inject providers here; production builds them from projects.json. */
  providerFor?: (project: ProjectConfig) => ChatProvider;
  logger?: boolean;
}

const PROJECT_PATH = /^\/v1\/projects\/([^/?#]+)/;

declare module "fastify" {
  interface FastifyRequest {
    project?: ProjectConfig;
    principal?: Principal;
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
    log: app.log,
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
        allowedHeaders: ["content-type", "authorization", USER_HEADER, "accept"],
        exposedHeaders: ["www-authenticate"],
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
    if (err instanceof KnowledgeError) return sendError(reply, err.status, err.code, err.message);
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

  app.get<P>("/v1/projects/:projectId/conversations", { preHandler: withPrincipal }, async (req) => ({
    conversations: await deps.storage.conversations.listConversations(ownerOf(req.principal!)),
  }));

  app.post<P & { Body: { title?: string } }>("/v1/projects/:projectId/conversations", { preHandler: withPrincipal }, async (req, reply) => {
    const title = typeof req.body?.title === "string" ? req.body.title.slice(0, 120) : "";
    reply.code(201);
    return deps.storage.conversations.createConversation(ownerOf(req.principal!), title);
  });

  app.get<{ Params: { projectId: string; conversationId: string } }>(
    "/v1/projects/:projectId/conversations/:conversationId/messages",
    { preHandler: withPrincipal },
    async (req, reply) => {
      const principal = req.principal!;
      const c = await deps.storage.conversations.getConversation(ownerOf(principal), req.params.conversationId);
      if (!c) return sendError(reply, 404, "conversation_not_found", "This conversation does not exist for this user.");
      return { messages: await visibleMessages(principal, await deps.storage.conversations.listMessages(c.id)) };
    },
  );

  /**
   * Stored conversations are shown as stored (they are not erased), but citation snippets from built-in documents the
   * user can no longer read are removed and marked unavailable; opening such a source is refused by GET /documents/:id.
   */
  async function visibleMessages(principal: Principal, messages: StoredMessage[]): Promise<Message[]> {
    const ids = messages.flatMap((m) => m.citations ?? []).map((c) => c.documentId).filter((x): x is string => !!x);
    const readable = ids.length ? await deps.storage.knowledge.readableDocumentIds(readerOf(principal), ids) : new Set<string>();
    return messages.map((m) => {
      const msg = publicMessage(m);
      if (msg.citations) {
        msg.citations = msg.citations.map((c: Citation) => (c.documentId && !readable.has(c.documentId) ? { ...c, snippet: "", available: false } : c));
      }
      return msg;
    });
  }

  app.post<P & { Body: ChatRequest }>("/v1/projects/:projectId/chat", { preHandler: withPrincipal }, async (req): Promise<ChatResponse> => {
    const controller = new AbortController();
    req.raw.on("close", () => req.raw.destroyed && controller.abort());
    let error: StreamEvent | null = null;
    const r = await chat.run(req.project!, req.principal!, req.body ?? ({} as ChatRequest), (e) => {
      if (e.event === "error") error = e;
    }, controller.signal);
    if (error) {
      const e = (error as Extract<StreamEvent, { event: "error" }>).data;
      throw new ChatError(e.code === "knowledge_unavailable" ? 503 : 502, e.code, e.message, e.retryable);
    }
    return {
      conversationId: r.conversationId,
      message: { id: r.messageId, conversationId: r.conversationId, role: "assistant", content: r.text, citations: r.citations.length ? r.citations : undefined, createdAt: new Date().toISOString(), status: r.status },
      actions: r.actions.length ? r.actions : undefined,
    };
  });

  app.post<P & { Body: ChatRequest }>("/v1/projects/:projectId/chat/stream", { preHandler: withPrincipal }, async (req, reply) => {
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
      await chat.run(req.project!, req.principal!, body, send, controller.signal);
    } catch (e) {
      const ce = e instanceof ChatError ? e : null;
      if (!ce) app.log.error({ err: e }, "stream failed");
      send({ event: "error", data: { code: ce?.code ?? "internal", message: ce?.message ?? "Something went wrong on the server.", retryable: ce ? ce.retryable : true } });
    } finally {
      finished = true;
      reply.raw.end();
    }
  });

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
    const storageKey = `${project.id}/${id}`;
    await deps.attachments.put(storageKey, bytes);
    const extractedText = extractText(contentType, name, bytes);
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

  type DocBody = { sourceId?: string; title?: string; text?: string; url?: string; visibility?: unknown; users?: unknown; groups?: unknown };
  app.post<P & { Body: DocBody }>("/v1/projects/:projectId/documents", { preHandler: withPrincipal }, async (req, reply) => {
    if (!builtinOnly(req, reply) || !browserManagementAllowed(req, reply)) return reply;
    const { title, text, url } = req.body ?? {};
    if (typeof title !== "string" || !title.trim() || typeof text !== "string" || !text.trim()) return sendError(reply, 400, "invalid_document", "title and text are required.");
    if (text.length > 200_000) return sendError(reply, 413, "document_too_large", "text is longer than 200,000 characters; split it.");
    const sourceId = typeof req.body.sourceId === "string" && req.body.sourceId ? req.body.sourceId.slice(0, 200) : randomUUID();
    const access = req.body.visibility === undefined ? undefined : { visibility: req.body.visibility, users: req.body.users, groups: req.body.groups };
    const info = await knowledge.ingest(req.project!, req.principal!, { sourceId, title: title.slice(0, 300), text, url: typeof url === "string" ? url : undefined }, access);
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
    return { results: await chat.retrieve(req.project!, req.principal!, query.slice(0, 2000), new AbortController().signal) };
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
