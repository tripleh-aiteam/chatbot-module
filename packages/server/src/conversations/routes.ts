/**
 * Conversation list, search, rename and branch (2.4). Every route needs a verified principal and works only on the
 * caller's OWN conversations: any other id (another user's, another tenant's, or one that never existed) gets 404.
 *
 * Branch semantics (docs/PROTOCOL.md "Conversation branches"): editing a sent message or asking for a new answer never
 * rewrites history. A NEW conversation is created with copies of the messages before the chosen user message; the
 * client then submits the edited (or the same) text there through the normal queue. The original keeps everything.
 * Waiting messages of the original never move: the caller decides to keep them (they keep running there) or cancel
 * them; without a decision the server answers 409 `source_has_pending`.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { MAX_TITLE_LENGTH, type ConversationBranchResponse } from "@triple-h/chatbot/protocol";
import { ChatError, ownerOf } from "../chat-service.js";
import type { QueueService } from "../queue/service.js";
import type { ConversationStore } from "../storage/types.js";

type Pre = (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => Promise<unknown>;
type P = { Params: { projectId: string } };
type C = { Params: { projectId: string; conversationId: string } };

const BASE = "/v1/projects/:projectId/conversations";
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const MAX_QUERY = 200;

/** A title as shown to people: no control characters, collapsed spaces, at most MAX_TITLE_LENGTH characters. */
export function cleanTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return [...raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim()].slice(0, MAX_TITLE_LENGTH).join("");
}

export function registerConversationRoutes(app: FastifyInstance, withPrincipal: Pre, deps: { conversations: ConversationStore; queue: QueueService }): void {
  const pre = { preHandler: withPrincipal as never };

  app.get<P & { Querystring: { q?: string; limit?: string } }>(BASE, pre, async (req) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (q.length > MAX_QUERY) throw new ChatError(400, "invalid_query", `The search text can be at most ${MAX_QUERY} characters.`);
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ChatError(400, "invalid_limit", "limit must be an integer from 1 to 200.");
    return { conversations: await deps.conversations.listConversations(ownerOf(req.principal!), limit, q || undefined) };
  });

  app.get<C>(`${BASE}/:conversationId`, pre, async (req) => {
    const c = await deps.conversations.getConversation(ownerOf(req.principal!), req.params.conversationId);
    if (!c) throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");
    return c;
  });

  app.patch<C & { Body: { title?: unknown } }>(`${BASE}/:conversationId`, pre, async (req) => {
    const title = cleanTitle(req.body?.title);
    if (!title) throw new ChatError(400, "invalid_title", `A title needs 1 to ${MAX_TITLE_LENGTH} characters.`);
    const c = await deps.conversations.renameConversation(ownerOf(req.principal!), req.params.conversationId, title);
    if (!c) throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");
    return c;
  });

  app.post<C & { Body: { fromMessageId?: unknown; kind?: unknown; sourcePending?: unknown; title?: unknown; clientRequestId?: unknown } }>(
    `${BASE}/:conversationId/branch`,
    pre,
    async (req, reply): Promise<ConversationBranchResponse> => {
      const principal = req.principal!;
      const owner = ownerOf(principal);
      const cid = req.params.conversationId;
      const body = req.body ?? {};
      if (typeof body.fromMessageId !== "string") throw new ChatError(400, "invalid_message_id", "fromMessageId is required.");
      if (body.kind !== "edit" && body.kind !== "regenerate") throw new ChatError(400, "invalid_kind", 'kind must be "edit" or "regenerate".');
      if (body.sourcePending !== undefined && body.sourcePending !== "keep" && body.sourcePending !== "cancel") {
        throw new ChatError(400, "invalid_source_pending", 'sourcePending must be "keep" or "cancel".');
      }
      if (body.clientRequestId !== undefined && (typeof body.clientRequestId !== "string" || !REQUEST_ID.test(body.clientRequestId))) {
        throw new ChatError(400, "invalid_request_id", "clientRequestId: 1-100 letters, digits or . _ : -");
      }
      const source = await deps.conversations.getConversation(owner, cid);
      if (!source) throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");

      // check the chosen message before anything changes (a cancelled queue cannot be brought back)
      const target = (await deps.conversations.listMessages(cid)).find((m) => m.id === body.fromMessageId);
      if (!target) throw new ChatError(404, "message_not_found", "That message is not part of this conversation.");
      if (target.role !== "user") throw new ChatError(400, "not_a_user_message", "Only your own messages can be edited or answered again.");

      // waiting messages of the original never move and never run silently against a changed conversation:
      // the caller decides what happens to them
      const snapshot = await deps.queue.snapshot(req.project!, principal, cid);
      let cancelledInSource = 0;
      if (snapshot.pending.length) {
        if (!body.sourcePending) {
          throw new ChatError(
            409,
            "source_has_pending",
            `${snapshot.pending.length} message(s) are still waiting in the original conversation. Choose to keep them there or cancel them.`,
          );
        }
        if (body.sourcePending === "cancel") cancelledInSource = await deps.queue.clear(principal, cid, snapshot.pending.at(-1)!.position);
      }

      const title = cleanTitle(body.title) || source.title || "Branch";
      const r = await deps.conversations.branchConversation(owner, {
        sourceId: cid,
        fromMessageId: body.fromMessageId,
        kind: body.kind,
        title,
        clientRequestId: (body.clientRequestId as string | undefined) ?? `branch:${randomUUID()}`,
      });
      if (r.error === "not_found") throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");
      if (r.error === "message_not_found") throw new ChatError(404, "message_not_found", "That message is not part of this conversation.");
      if (r.error === "not_a_user_message") throw new ChatError(400, "not_a_user_message", "Only your own messages can be edited or answered again.");
      if (r.error === "request_conflict") throw new ChatError(409, "request_conflict", "This clientRequestId was already used for a different request.");
      if (r.error) throw new ChatError(500, "branch_failed", "The branch could not be created.");
      reply.code(r.created ? 201 : 200);
      return { conversation: r.conversation, copiedMessages: r.copied, cancelledInSource, source: r.source };
    },
  );
}
