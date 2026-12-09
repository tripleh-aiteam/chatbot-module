/**
 * Application awareness routes (2.8; docs/ACTIONS.md).
 *
 *   GET  /v1/projects/:projectId/app                                       pages and tools THIS user may use
 *   POST …/conversations/:cid/messages/:mid/actions/:index/check           re-check one offered action now
 *   POST …/conversations/:cid/messages/:mid/actions/:index/run             run a SERVER tool once, after confirmation
 *
 * Every check uses the caller's verified principal and the project's CURRENT configuration, so an action offered
 * yesterday (or restored from history) is refused when the user lost the role or the tool was removed. Another user's
 * conversation or message is 404, exactly like a missing one.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sanitizeAction, type ActionCheck, type ActionRunResult, type AppInfo, type ChatAction } from "@triple-h/chatbot/protocol";
import { authorizeAction, needsConfirm, text, toolCalling, visibleMenu, visibleTools } from "../app-registry.js";
import { ChatError, ownerOf } from "../chat-service.js";
import type { ProjectConfig } from "../projects.js";
import type { ActionRun, ConversationStore } from "../storage/types.js";
import { callServerTool } from "../tool-runner.js";
import type { Principal } from "../auth/types.js";

type Pre = (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => Promise<unknown>;
type A = { Params: { projectId: string; conversationId: string; messageId: string; index: string }; Querystring: { lang?: string } };

const MAX_ACTIONS = 50;

function lang(q: { lang?: string } | undefined): "en" | "ko" {
  return q?.lang === "ko" ? "ko" : "en";
}

/** What the client is told about an earlier run. A run still "running" is never repeated. */
export function runResult(run: ActionRun): ActionRunResult {
  if (run.status === "running") {
    return { status: "failed", alreadyRun: true, error: { code: "tool_started", message: "This action was already started. Its outcome is not known here; check in the application." } };
  }
  return { status: run.status, message: run.message, error: run.error, alreadyRun: true };
}

export function registerActionRoutes(app: FastifyInstance, withPrincipal: Pre, deps: { conversations: ConversationStore; log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void } }): void {
  const pre = { preHandler: withPrincipal as never };

  app.get<{ Params: { projectId: string }; Querystring: { lang?: string } }>("/v1/projects/:projectId/app", pre, async (req): Promise<AppInfo> => {
    const project = (req as unknown as { project: ProjectConfig }).project;
    const principal = req.principal!;
    const l = lang(req.query);
    return {
      menu: visibleMenu(project, principal).map((m) => ({ id: m.id, label: text(m.label, l), path: m.path, ...(m.description ? { description: m.description } : {}) })),
      tools: visibleTools(project, principal).map((t) => ({
        name: t.name,
        label: text(t.label, l),
        description: t.description,
        run: t.run,
        confirm: needsConfirm(t),
        params: Object.fromEntries(Object.entries(t.params ?? {}).map(([k, s]) => [k, { type: s.type, ...(s.description ? { description: s.description } : {}), ...(s.required ? { required: true } : {}), ...(s.enum ? { enum: s.enum } : {}) }])),
      })),
      toolCalling: toolCalling(project),
    };
  });

  /** The offered action, re-checked for this user now. Throws ChatError 404/403. */
  async function load(req: FastifyRequest<A>): Promise<{ project: ProjectConfig; principal: Principal; messageId: string; conversationId: string; index: number; action: ChatAction }> {
    const project = (req as unknown as { project: ProjectConfig }).project;
    const principal = req.principal!;
    const c = await deps.conversations.getConversation(ownerOf(principal), req.params.conversationId);
    if (!c) throw new ChatError(404, "conversation_not_found", "This conversation does not exist for this user.");
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_ACTIONS) throw new ChatError(400, "invalid_action", "The action index is not valid.");
    const m = (await deps.conversations.listMessages(c.id)).find((x) => x.id === req.params.messageId && x.role === "assistant");
    if (!m) throw new ChatError(404, "message_not_found", "This answer does not exist in this conversation.");
    const stored = m.actions?.[index];
    if (!stored) throw new ChatError(404, "action_not_found", "This answer has no such action.");
    const safe = sanitizeAction(stored);
    const auth = safe ? authorizeAction(project, principal, safe, lang(req.query)) : ({ ok: false, reason: "unsafe" } as const);
    if (!auth.ok) {
      deps.log.warn({ project: project.id, reason: auth.reason }, "an offered action was refused on re-check");
      throw new ChatError(403, "action_not_allowed", "This action is no longer available to you.");
    }
    return { project, principal, messageId: m.id, conversationId: c.id, index, action: auth.action };
  }

  const ACTION = "/v1/projects/:projectId/conversations/:conversationId/messages/:messageId/actions/:index";

  app.post<A>(`${ACTION}/check`, pre, async (req): Promise<ActionCheck> => {
    const a = await load(req);
    const out: ActionCheck = { allowed: true, action: a.action };
    if (a.action.type === "ui_command" && a.action.run === "server") {
      const run = await deps.conversations.getActionRun(a.messageId, a.index);
      if (run) out.run = runResult(run);
    }
    return out;
  });

  app.post<A & { Body: { confirmed?: boolean } }>(`${ACTION}/run`, pre, async (req): Promise<ActionRunResult> => {
    const a = await load(req);
    if (a.action.type !== "ui_command" || a.action.run !== "server") throw new ChatError(400, "not_a_server_tool", "This action runs in the page, not on the server.");
    const tool = visibleTools(a.project, a.principal).find((t) => t.name === (a.action as { command: string }).command)!;
    if (needsConfirm(tool) && req.body?.confirmed !== true) throw new ChatError(409, "confirmation_required", "Confirm the action and its exact details first.");
    const claim = await deps.conversations.claimActionRun(a.messageId, a.index, a.principal.subject);
    if (!claim.claimed) return runResult(claim.run);
    const params = (a.action.params ?? {}) as Record<string, unknown>;
    const outcome = await callServerTool(tool, a.principal, { params, projectId: a.project.id, conversationId: a.conversationId, messageId: a.messageId, actionIndex: a.index });
    await deps.conversations.finishActionRun(a.messageId, a.index, outcome);
    // the tool name and outcome code only: never parameter values or the application's message
    deps.log.info({ project: a.project.id, tool: tool.name, status: outcome.status, code: outcome.error?.code }, "server tool ran");
    return outcome;
  });
}
