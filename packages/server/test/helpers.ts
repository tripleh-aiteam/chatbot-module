import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SSEParser, type StreamEvent } from "@triple-h/chatbot/protocol";
import type { FastifyInstance } from "fastify";
import { buildApp, type AppDeps } from "../src/app.js";
import type { Principal } from "../src/auth/types.js";
import { LocalDiskAttachmentStorage } from "../src/attachments/index.js";
import { ProjectRegistry, type ProjectConfig } from "../src/projects.js";
import type { ChatProvider, ProviderInput } from "../src/providers/index.js";
import type { DocumentInput } from "../src/rag/types.js";
import { KnowledgeService } from "../src/rag/knowledge.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import type { Storage } from "../src/storage/types.js";

export const ORIGIN = "http://127.0.0.1:4310";

export function project(over: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    id: "demo",
    name: "Demo",
    allowedOrigins: [ORIGIN],
    provider: { kind: "mock", delayMs: 0 },
    rag: { kind: "builtin", topK: 3 },
    attachments: { enabled: true },
    auth: { kind: "demo" },
    ...over,
  };
}

/** A verified principal for direct store/service tests. */
export function principal(over: Partial<Principal> = {}): Principal {
  return { subject: "alice", tenantId: "acme", projectId: "demo", roles: ["contributor"], groups: [], method: "jwt", demo: false, ...over };
}

/** Store a project-wide fixture document (what `npm run db:seed` does), bypassing the API. */
export async function seedShared(storage: Storage, p: ProjectConfig, doc: DocumentInput, tenantId = "demo") {
  return new KnowledgeService(storage.knowledge).ingestAs(p, { tenantId, projectId: p.id, namespace: "fixture:demo", ownerSubject: "system:fixtures" }, doc, {
    visibility: "project",
    grantUsers: [],
    grantGroups: [],
  });
}

export async function testApp(
  opts: {
    projects?: ProjectConfig[];
    storage?: Storage;
    providerFor?: (p: ProjectConfig) => ChatProvider;
    /** Builds each configured provider of the chain (2.7); the chain itself (fallbacks, cooldown) stays real. */
    providerForConfig?: AppDeps["providerForConfig"];
    policy?: Partial<Pick<AppDeps["config"], "environment" | "allowDemoAuth">>;
    queue?: AppDeps["queue"];
    lifecycle?: AppDeps["lifecycle"];
    attachments?: (dir: string) => AppDeps["attachments"];
    transcriberFor?: AppDeps["transcriberFor"];
  } = {},
) {
  const storage = opts.storage ?? createMemoryStorage();
  const dir = mkdtempSync(path.join(tmpdir(), "chatbot-att-"));
  const app = await buildApp({
    config: { maxAttachmentBytes: 64 * 1024, logLevel: "silent", environment: "development", allowDemoAuth: true, ...opts.policy },
    projects: new ProjectRegistry(opts.projects ?? [project()]),
    storage,
    attachments: opts.attachments ? opts.attachments(dir) : new LocalDiskAttachmentStorage(dir),
    providerFor: opts.providerFor,
    providerForConfig: opts.providerForConfig,
    transcriberFor: opts.transcriberFor,
    logger: false,
    queue: { tickMs: 50, ...opts.queue },
    lifecycle: { autoStart: false, ...opts.lifecycle },
  });
  return { app, storage, dir };
}

/** POST to the stream route through inject() and parse the SSE body into events. */
export async function streamChat(app: FastifyInstance, projectId: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: "POST", url: `/v1/projects/${projectId}/chat/stream`, payload: body as object, headers: { "content-type": "application/json", ...headers } });
  const events: StreamEvent[] = [];
  const parser = new SSEParser((event, data) => events.push({ event, data: JSON.parse(data) } as StreamEvent));
  parser.push(res.body);
  parser.end();
  return { res, events, text: events.filter((e) => e.event === "token").map((e) => (e.data as { delta: string }).delta).join("") };
}

/**
 * A deterministic provider that records EVERYTHING it was given (the model-bound payload: prompt, history, citations,
 * query, context) and replies with fixed chunks. Security tests assert on JSON.stringify(seen), not on the answer.
 */
export function recordingProvider(chunks: { type: string; [k: string]: unknown }[]) {
  const seen: (Omit<ProviderInput, "project"> & { messages: { role: string; content: string }[] })[] = [];
  const provider: ChatProvider = {
    kind: "recording",
    async *stream(input) {
      const { project: _p, ...payload } = input;
      seen.push(structuredClone(payload));
      for (const c of chunks) yield c as never;
    },
  };
  return { provider, seen, payload: () => JSON.stringify(seen) };
}
