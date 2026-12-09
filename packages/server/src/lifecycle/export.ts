/**
 * Conversation exports (JSON = complete and machine-readable; Markdown = a readable transcript).
 *
 * An export shows what the owner can see in the conversation today, under the same rules as GET …/messages:
 *  - stored message text is included as stored (the visible-history policy), with its status;
 *  - citation excerpts of sources the owner can no longer open are removed and marked unavailable;
 *  - attachments appear as metadata only (no file contents, no extracted text, no storage keys);
 *  - actions are INERT records (re-sanitized; never instructions);
 *  - no tokens, credentials, keys, internal paths, provenance bookkeeping or configuration.
 */
import {
  EXPORT_FORMAT_ID,
  sanitizeAction,
  type AttachmentRef,
  type ChatAction,
  type Citation,
  type ConversationExport,
  type ExportedAttachment,
  type ExportedMessage,
  type Message,
} from "@triple-h/chatbot/protocol";
import { readerOf } from "../auth/permissions.js";
import type { Principal } from "../auth/types.js";
import type { KnowledgeStore } from "../rag/types.js";
import { publicMessage } from "../storage/memory.js";
import type { ActionRun, StoredMessage } from "../storage/types.js";
import type { ExportData } from "./types.js";

export const EXPORT_NOTICES: ConversationExport["notices"] = {
  attachments: "Attachments are listed by name, type and size only. File contents are not included in this export.",
  actions:
    "Recorded actions are inert history of what an answer offered. Nothing in this file is run when it is opened or imported. Outcomes are included for server tools that were run; pages and page tools have no recorded outcome.",
  citations: "Sources you can no longer open are marked unavailable and their excerpts are removed.",
  modelInput:
    "Exporting shows what is stored for you; it does not make this text available as input for future answers. Earlier answers based on sources you can no longer open are still withheld from the model.",
};

/**
 * Stored conversations are shown as stored (they are not erased), but citation snippets from built-in documents the
 * user can no longer read are removed and marked unavailable; stored actions are sanitized again. Shared by
 * GET …/messages and the export.
 */
export async function visibleMessages(knowledge: KnowledgeStore, principal: Principal, messages: StoredMessage[]): Promise<Message[]> {
  const ids = messages.flatMap((m) => m.citations ?? []).map((c) => c.documentId).filter((x): x is string => !!x);
  const readable = ids.length ? await knowledge.readableDocumentIds(readerOf(principal), ids) : new Set<string>();
  return messages.map((m) => {
    const msg = publicMessage(m);
    if (msg.actions) {
      const safe = msg.actions.map(sanitizeAction).filter((x): x is ChatAction => !!x);
      msg.actions = safe.length ? safe : undefined;
    }
    if (msg.citations) {
      msg.citations = msg.citations.map((c: Citation) => (c.documentId && !readable.has(c.documentId) ? { ...c, snippet: "", available: false } : c));
    }
    return msg;
  });
}

/** A recorded server-tool run as an inert outcome (never who ran it: only the owner can, and the export is theirs). */
function outcomeOf(r: ActionRun | undefined): { outcome?: NonNullable<ExportedMessage["recordedActions"]>[number]["outcome"] } {
  if (!r) return {};
  if (r.status === "running") return { outcome: { status: "unknown", at: r.createdAt } };
  return { outcome: { status: r.status, ...(r.message ? { message: r.message } : {}), ...(r.error ? { error: { code: r.error.code, message: r.error.message } } : {}), at: r.finishedAt ?? r.createdAt } };
}

const attachment = (a: AttachmentRef): ExportedAttachment => ({ id: a.id, name: a.name, contentType: a.contentType, sizeBytes: a.sizeBytes, contentIncluded: false });

/** `itemAttachments`: public metadata of attachments linked by items that never started (they have no message yet). */
export function buildExport(data: ExportData, visible: Message[], itemAttachments: AttachmentRef[] = [], now = new Date()): ConversationExport {
  const errors = new Map<string, { code: string; message: string }>();
  for (const i of data.items) if (i.answerMessageId && i.error) errors.set(i.answerMessageId, { code: i.error.code, message: i.error.message });
  const byId = new Map<string, AttachmentRef>(itemAttachments.map((a) => [a.id, a]));
  for (const m of visible) for (const a of m.attachments ?? []) byId.set(a.id, a);
  const runs = new Map(data.actionRuns.map((r) => [`${r.messageId}:${r.index}`, r]));
  return {
    format: EXPORT_FORMAT_ID,
    version: 1,
    exportedAt: now.toISOString(),
    notices: EXPORT_NOTICES,
    conversation: { ...data.conversation },
    queue: { state: data.queue.state, pauseReason: data.queue.pauseReason },
    messages: visible
      .filter((m) => m.role !== "system")
      .map((m): ExportedMessage => {
        const out: ExportedMessage = { id: m.id, role: m.role, status: m.status ?? "complete", createdAt: m.createdAt, content: m.content };
        if (m.citations?.length) {
          out.citations = m.citations.map((c) => ({
            index: c.index,
            title: c.title,
            sourceId: c.sourceId,
            url: c.url,
            snippet: c.available === false ? undefined : c.snippet || undefined,
            available: c.available !== false,
          }));
        }
        if (m.attachments?.length) out.attachments = m.attachments.map(attachment);
        if (m.actions?.length) out.recordedActions = m.actions.map((action, i) => ({ inert: true as const, action, ...outcomeOf(runs.get(`${m.id}:${i}`)) }));
        const err = errors.get(m.id);
        if (err && (m.status === "error" || m.status === "interrupted")) out.error = err;
        return out;
      }),
    unansweredSubmissions: data.items
      .filter((i) => !i.userMessageId)
      .map((i) => ({
        position: i.position,
        state: i.state,
        content: i.content,
        // ids of attachments that no longer exist are dropped (their metadata is gone)
        attachments: i.attachmentIds.map((id) => byId.get(id)).filter((a): a is AttachmentRef => !!a).map(attachment),
        createdAt: i.createdAt,
        error: i.error ? { code: i.error.code, message: i.error.message } : undefined,
      })),
  };
}

const STATUS_LABEL: Record<ExportedMessage["status"], string> = {
  complete: "",
  streaming: " · being generated when exported (partial)",
  cancelled: " · stopped (partial answer)",
  interrupted: " · interrupted (outcome unknown)",
  error: " · failed",
};

/** Plain text that a Markdown viewer shows as text: HTML is neutralized (the JSON export keeps the exact text). */
function text(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Inline code that cannot be broken out of. */
function code(s: string): string {
  const clean = s.replace(/[\r\n]+/g, " ");
  const fence = "`".repeat(Math.max(1, ...(clean.match(/`+/g) ?? [""]).map((m) => m.length + 1)));
  return `${fence} ${clean} ${fence}`;
}

function describeAction(a: ChatAction): string {
  if (a.type === "navigate") return `navigate to ${code(a.to)}${a.external ? " (external)" : ""}${a.label ? ` (label ${code(a.label)})` : ""}`;
  if (a.type === "ui_command") return `UI command ${code(a.command)}${a.params ? ` with ${code(JSON.stringify(a.params))}` : ""}`;
  return `suggested replies ${a.replies.map(code).join(", ")}`;
}

function outcomeText(o: NonNullable<NonNullable<ExportedMessage["recordedActions"]>[number]["outcome"]>): string {
  if (o.status === "unknown") return `started ${o.at}; outcome unknown (it may or may not have happened)`;
  if (o.status === "done") return `done ${o.at}${o.message ? `: ${text(o.message)}` : ""}`;
  return `failed ${o.at}${o.error ? ` (${code(o.error.code)}: ${text(o.error.message)})` : ""}`;
}

const human = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`);

export function toMarkdown(x: ConversationExport): string {
  const lines: string[] = [];
  lines.push(`# ${text(x.conversation.title || "Untitled conversation")}`, "");
  lines.push(`- Conversation: ${code(x.conversation.id)} (project ${code(x.conversation.projectId)})`);
  lines.push(`- Created: ${x.conversation.createdAt} · Last activity: ${x.conversation.updatedAt}`);
  lines.push(`- Exported: ${x.exportedAt} · Queue: ${x.queue.state}${x.queue.pauseReason ? ` (${x.queue.pauseReason})` : ""}`);
  lines.push("");
  for (const n of Object.values(x.notices)) lines.push(`> ${n}`);
  lines.push("");
  for (const m of x.messages) {
    lines.push("---", "", `### ${m.role === "user" ? "User" : "Assistant"} · ${m.createdAt}${STATUS_LABEL[m.status]}`, "");
    lines.push(m.content ? text(m.content) : "_(no text)_", "");
    if (m.error) lines.push(`_Error ${code(m.error.code)}: ${text(m.error.message)}_`, "");
    if (m.attachments?.length) {
      lines.push("Attachments (file contents not included):");
      for (const a of m.attachments) lines.push(`- ${text(a.name)} (${text(a.contentType)}, ${human(a.sizeBytes)})`);
      lines.push("");
    }
    if (m.citations?.length) {
      lines.push("Sources:");
      for (const c of m.citations) {
        const where = c.url ? ` — ${code(c.url)}` : "";
        lines.push(c.available ? `${c.index}. ${text(c.title)}${where}${c.snippet ? `: “${text(c.snippet)}”` : ""}` : `${c.index}. ${text(c.title)} — no longer available to you (excerpt removed)`);
      }
      lines.push("");
    }
    if (m.recordedActions?.length) {
      lines.push("Recorded actions (inert history; not run):");
      for (const r of m.recordedActions) lines.push(`- ${describeAction(r.action)}${r.outcome ? ` → ${outcomeText(r.outcome)}` : ""}`);
      lines.push("");
    }
  }
  if (x.unansweredSubmissions.length) {
    lines.push("---", "", "## Submitted but not answered", "");
    for (const u of x.unansweredSubmissions) {
      const why = u.state === "queued" ? "waiting" : u.error ? `${u.state}: ${text(u.error.message)}` : u.state;
      lines.push(`- #${u.position} (${why}): ${text(u.content.replace(/\s+/g, " "))}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** A safe download name: never derived from user text (titles may contain anything). */
export function exportFilename(conversationId: string, format: "json" | "markdown", now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  const id = conversationId.replace(/[^0-9a-f]/gi, "").slice(0, 8) || "unknown";
  return `chatbot-conversation-${day}-${id}.${format === "json" ? "json" : "md"}`;
}
