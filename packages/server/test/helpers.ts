import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SSEParser, type StreamEvent } from "@triple-h/chatbot/protocol";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { LocalDiskAttachmentStorage } from "../src/attachments/index.js";
import { ProjectRegistry, type ProjectConfig } from "../src/projects.js";
import type { ChatProvider } from "../src/providers/index.js";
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
    ...over,
  };
}

export async function testApp(opts: { projects?: ProjectConfig[]; storage?: Storage; providerFor?: (p: ProjectConfig) => ChatProvider } = {}) {
  const storage = opts.storage ?? createMemoryStorage();
  const dir = mkdtempSync(path.join(tmpdir(), "chatbot-att-"));
  const app = await buildApp({
    config: { maxAttachmentBytes: 64 * 1024, logLevel: "silent" },
    projects: new ProjectRegistry(opts.projects ?? [project()]),
    storage,
    attachments: new LocalDiskAttachmentStorage(dir),
    providerFor: opts.providerFor,
    logger: false,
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

/** A provider that records the prompt it was given and replies with fixed chunks. */
export function recordingProvider(chunks: { type: string; [k: string]: unknown }[]) {
  const seen: { messages: { role: string; content: string }[] }[] = [];
  const provider: ChatProvider = {
    kind: "recording",
    async *stream(input) {
      seen.push({ messages: input.messages });
      for (const c of chunks) yield c as never;
    },
  };
  return { provider, seen };
}
