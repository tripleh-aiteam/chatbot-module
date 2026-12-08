/**
 * Queue routes (v2). All need a verified principal (the app's withPrincipal preHandler) and the caller's own
 * conversation: another user's or tenant's conversation id gets 404, as if it did not exist.
 */
import { formatConversationEvent, type QueueSnapshot } from "@triple-h/chatbot/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { QueueService, SubmitBody } from "./service.js";

type Pre = (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => Promise<unknown>;
type C = { Params: { projectId: string; conversationId: string } };
type I = { Params: { projectId: string; conversationId: string; itemId: string } };

const BASE = "/v1/projects/:projectId/conversations/:conversationId";

export function registerQueueRoutes(app: FastifyInstance, withPrincipal: Pre, queue: QueueService): void {
  const pre = { preHandler: withPrincipal as never };
  // Open event streams end when the server closes (graceful shutdown must not wait for clients to disconnect).
  const open = new Set<() => void>();
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    for (const end of [...open]) end();
  });

  /** Owner check + refresh of the owner's authorization window. Returns the snapshot after `then`. */
  const owned = async (req: FastifyRequest<C>) => {
    await queue.requireConversation(req.principal!, req.params.conversationId);
    await queue.touch(req.principal!, req.params.conversationId);
  };
  const snap = (req: FastifyRequest<C>): Promise<QueueSnapshot> => queue.snapshot(req.project!, req.principal!, req.params.conversationId);

  app.get<C>(`${BASE}/queue`, pre, async (req) => {
    await owned(req);
    return snap(req);
  });

  app.post<C & { Body: SubmitBody }>(`${BASE}/queue`, pre, async (req, reply) => {
    await queue.requireConversation(req.principal!, req.params.conversationId);
    const { item, created } = await queue.submit(req.project!, req.principal!, req.params.conversationId, req.body ?? {});
    reply.code(created ? 201 : 200);
    return { item, created, snapshot: await snap(req) };
  });

  app.patch<I & { Body: { message?: unknown; attachmentIds?: unknown; version?: unknown } }>(`${BASE}/queue/items/:itemId`, pre, async (req) => {
    await owned(req);
    return queue.edit(req.project!, req.principal!, req.params.conversationId, req.params.itemId, req.body ?? {});
  });

  app.delete<I & { Querystring: { version?: string } }>(`${BASE}/queue/items/:itemId`, pre, async (req) => {
    await owned(req);
    return queue.remove(req.principal!, req.params.conversationId, req.params.itemId, req.query.version);
  });

  app.post<C & { Body: { upToPosition?: unknown } }>(`${BASE}/queue/clear`, pre, async (req) => {
    await owned(req);
    const cancelled = await queue.clear(req.principal!, req.params.conversationId, req.body?.upToPosition);
    return { cancelled, snapshot: await snap(req) };
  });

  app.post<C>(`${BASE}/queue/stop`, pre, async (req) => {
    await owned(req);
    await queue.stop(req.principal!, req.params.conversationId);
    return snap(req);
  });

  app.post<C>(`${BASE}/queue/resume`, pre, async (req) => {
    await queue.requireConversation(req.principal!, req.params.conversationId);
    await queue.resume(req.principal!, req.params.conversationId);
    return snap(req);
  });

  app.post<I & { Body: { version?: unknown } }>(`${BASE}/queue/items/:itemId/retry`, pre, async (req) => {
    await queue.requireConversation(req.principal!, req.params.conversationId);
    await queue.retry(req.principal!, req.params.conversationId, req.params.itemId, req.body?.version);
    return snap(req);
  });

  app.post<I & { Body: { version?: unknown } }>(`${BASE}/queue/items/:itemId/skip`, pre, async (req) => {
    await queue.requireConversation(req.principal!, req.params.conversationId);
    await queue.skip(req.principal!, req.params.conversationId, req.params.itemId, req.body?.version);
    return snap(req);
  });

  /**
   * Live events of one conversation: a snapshot first (authoritative state, including the answer text so far), then
   * run.* events and a new snapshot after every change. Closing this stream changes nothing on the server. On
   * reconnect the client gets a fresh snapshot (no replay); token offsets let it drop text it already has.
   */
  app.get<C>(`${BASE}/events`, pre, async (req, reply) => {
    await owned(req);
    const cid = req.params.conversationId;
    reply.hijack();
    reply.raw.writeHead(200, {
      ...(reply.getHeaders() as Record<string, string>),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    let closed = false;
    const write = (s: string) => {
      if (!closed && !reply.raw.writableEnded) reply.raw.write(s);
    };
    write(": stream open\n\n");

    let sending = false;
    let again = false;
    let lastVersion = -1;
    let lastText = -1;
    const sendSnapshot = async () => {
      if (sending) {
        again = true;
        return;
      }
      sending = true;
      try {
        do {
          again = false;
          const s = await snap(req);
          const len = s.active?.text.length ?? -1;
          if (s.version !== lastVersion || len !== lastText) {
            lastVersion = s.version;
            lastText = len;
            write(formatConversationEvent({ event: "snapshot", data: s }, `s${s.version}`));
          }
        } while (again && !closed);
      } catch (e) {
        req.log.warn({ err: (e as Error).message }, "queue events: snapshot failed");
      } finally {
        sending = false;
      }
    };
    const unsubscribe = queue.events.subscribe(cid, (m) => {
      if (m.type === "changed") void sendSnapshot();
      else if (m.type === "deleted") {
        // the conversation is gone: say so once and end (the client must not reconnect to it)
        write(formatConversationEvent({ event: "conversation.deleted", data: { conversationId: cid } }));
        end();
      } else write(formatConversationEvent(m.event));
    });
    const keepalive = setInterval(() => write(": keepalive\n\n"), 15_000);
    // the stream was authorized by a token that expires: end it then; the client reconnects with a fresh token
    const expiresIn = req.principal!.expiresAt ? req.principal!.expiresAt - Date.now() : undefined;
    const expiry =
      expiresIn !== undefined
        ? setTimeout(() => {
            write(formatConversationEvent({ event: "auth_expired", data: {} }));
            cleanup();
            reply.raw.end();
          }, Math.max(0, Math.min(expiresIn, 2_147_000_000)))
        : undefined;
    const cleanup = () => {
      closed = true;
      unsubscribe();
      clearInterval(keepalive);
      if (expiry) clearTimeout(expiry);
    };
    const end = () => {
      cleanup();
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    open.add(end);
    reply.raw.on("close", () => {
      open.delete(end);
      cleanup();
    });
    // a stream that was still being authorized when shutdown began must not keep the server open
    if (closing) end();
    await sendSnapshot();
  });
}
