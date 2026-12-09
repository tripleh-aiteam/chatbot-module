/**
 * Server tools (2.8): after the user confirmed, the chatbot server calls the PROJECT'S OWN endpoint once.
 *
 *   POST {tool.server.url}
 *   Authorization: Bearer <assertion for the clicking user, purpose "tool">   (auth/assertion.ts)
 *   Idempotency-Key: <messageId>:<actionIndex>                               (the same key for this action, always)
 *   { tool, params, projectId, conversationId, messageId, actionIndex }
 *   -> 2xx { message?: string }   shown to the user as plain text (at most 2000 characters)
 *
 * The endpoint must verify the assertion and apply its own permission checks: the chatbot's checks decide what is
 * OFFERED, the application decides what is ALLOWED. Nothing here retries: a timeout means the outcome is unknown and
 * is reported as such.
 */
import type { ActionRunResult } from "@triple-h/chatbot/protocol";
import type { ToolConfig } from "./app-registry.js";
import { upstreamIdentityHeaders } from "./auth/assertion.js";
import type { Principal } from "./auth/types.js";
import { fetchWithTimeout } from "./providers/http-util.js";

const clean = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, n) : undefined);

export async function callServerTool(
  tool: ToolConfig,
  principal: Principal,
  call: { params: Record<string, unknown>; projectId: string; conversationId: string; messageId: string; actionIndex: number },
): Promise<Pick<ActionRunResult, "status" | "message" | "error">> {
  const server = tool.server!;
  let res: Response;
  try {
    const identity = await upstreamIdentityHeaders(server.identity, principal, "tool");
    res = await fetchWithTimeout(
      server.url,
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": `${call.messageId}:${call.actionIndex}`, ...identity },
        body: JSON.stringify({ tool: tool.name, ...call }),
      },
      server.timeoutMs ?? 10_000,
    );
  } catch (e) {
    const timeout = (e as { code?: string }).code === "upstream_timeout";
    return {
      status: "failed",
      error: timeout
        ? { code: "tool_outcome_unknown", message: "The application did not answer in time. The action may or may not have happened; check in the application before trying again." }
        : { code: "tool_unreachable", message: "The application could not be reached. Nothing was done." },
    };
  }
  let body: { message?: unknown; error?: { message?: unknown } } = {};
  let timer: NodeJS.Timeout | undefined;
  try {
    // the body has its own deadline: a slow body must not hold the request open
    const slow = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("slow body")), server.timeoutMs ?? 10_000)));
    body = (await Promise.race([res.json(), slow])) as typeof body;
  } catch {
    /* a non-JSON or slow answer: the status alone decides */
  } finally {
    clearTimeout(timer);
  }
  if (res.ok) return { status: "done", message: clean(body?.message, 2000) || undefined };
  return {
    status: "failed",
    error: {
      code: res.status === 401 || res.status === 403 ? "tool_refused" : `tool_failed_${res.status}`,
      message: clean(body?.error?.message, 300) || (res.status === 403 ? "The application refused this action for you." : "The application could not do this."),
    },
  };
}
