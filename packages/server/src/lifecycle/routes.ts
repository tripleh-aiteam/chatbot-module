/**
 * Lifecycle routes (v2). Export and delete need a verified principal and the caller's OWN conversation: any other
 * conversation id (another user's, another tenant's, or one that never existed) gets the same 404.
 *
 * The /dev/lifecycle routes exist only when CHATBOT_ENV=development and only for projects with devLifecycleControls
 * (refused in production at start-up). They operate on the project's FICTIONAL review data.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ChatError } from "../chat-service.js";
import type { FaultInjectingAttachmentStorage } from "./faults.js";
import type { CleanupWorker, LifecycleService, RetentionService } from "./service.js";
import type { LifecycleStore } from "./types.js";
import { ownerOf } from "../chat-service.js";

type Pre = (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => Promise<unknown>;
type C = { Params: { projectId: string; conversationId: string } };
type P = { Params: { projectId: string } };

const BASE = "/v1/projects/:projectId/conversations/:conversationId";

export function registerLifecycleRoutes(
  app: FastifyInstance,
  withPrincipal: Pre,
  deps: { service: LifecycleService; retention: RetentionService; cleanup: CleanupWorker; store: LifecycleStore; faults?: FaultInjectingAttachmentStorage; devControls: boolean },
): void {
  const pre = { preHandler: withPrincipal as never };

  app.get<C & { Querystring: { format?: string } }>(`${BASE}/export`, pre, async (req, reply) => {
    const format = req.query.format ?? "json";
    if (format !== "json" && format !== "markdown") throw new ChatError(400, "invalid_format", 'format must be "json" or "markdown".');
    const out = await deps.service.export(req.principal!, req.params.conversationId, format);
    return reply
      .header("content-type", out.contentType)
      .header("content-disposition", `attachment; filename="${out.filename}"`)
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .send(out.body);
  });

  app.delete<C>(BASE, pre, async (req) => deps.service.delete(req.principal!, req.params.conversationId));

  if (!deps.devControls) return;

  // --- development only ----------------------------------------------------------------------------------------------
  const dev = async (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => {
    await withPrincipal(req, reply);
    if (reply.sent) return reply;
    if (!req.project!.devLifecycleControls) return reply.code(404).send({ error: { code: "not_found", message: "Not found." } });
  };
  const devPre = { preHandler: dev as never };
  const DEV = "/v1/projects/:projectId/dev/lifecycle";
  const state = async (req: FastifyRequest<P>) => ({
    plan: await deps.retention.plan(req.project!),
    cleanup: await deps.store.cleanupStatus([req.project!.id]),
    faults: { pendingFailures: deps.faults?.pendingFailures ?? 0, injected: deps.faults?.injected ?? 0 },
  });

  app.get<P>(DEV, devPre, async (req) => state(req));

  app.post<P & { Body: { failNext?: unknown } }>(`${DEV}/cleanup-faults`, devPre, async (req) => {
    deps.faults?.failNextDeletes(typeof req.body?.failNext === "number" ? req.body.failNext : 0);
    return state(req);
  });

  app.post<P & { Body: { retryNow?: unknown } }>(`${DEV}/cleanup/run`, devPre, async (req) => {
    if (req.body?.retryNow === true) await deps.store.retryCleanupNow([req.project!.id]);
    const pass = await deps.cleanup.runOnce();
    return { pass, ...(await state(req)) };
  });

  app.post<P & { Body: { conversationId?: unknown; days?: unknown } }>(`${DEV}/backdate`, devPre, async (req) => {
    const days = typeof req.body?.days === "number" && req.body.days >= 0 && req.body.days <= 3650 ? req.body.days : NaN;
    if (typeof req.body?.conversationId !== "string" || Number.isNaN(days)) throw new ChatError(400, "invalid_request", "conversationId and days (0-3650) are required.");
    // only the caller's own (fictional) conversation
    const ok = await deps.store.setActivity(ownerOf(req.principal!), req.body.conversationId, new Date(Date.now() - days * 86_400_000));
    if (!ok) throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");
    return state(req);
  });

  app.post<P & { Body: { confirm?: unknown } }>(`${DEV}/retention/activate`, devPre, async (req) => {
    await deps.retention.activate(req.project!, Number(req.body?.confirm), `review-page:${req.principal!.subject}`);
    return state(req);
  });

  app.post<P>(`${DEV}/retention/run`, devPre, async (req) => {
    const sweep = await deps.retention.sweep(req.project!);
    deps.cleanup.kick();
    return { sweep, ...(await state(req)) };
  });

  app.post<P>(`${DEV}/retention/deactivate`, devPre, async (req) => {
    await deps.retention.deactivate(req.project!);
    return state(req);
  });
}
