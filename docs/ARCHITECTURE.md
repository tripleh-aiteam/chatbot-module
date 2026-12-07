# Architecture

## Boundaries

```
packages/chatbot  (@triple-h/chatbot — browser-safe, no server dependencies)
  src/protocol    wire types, SSE parser/formatter, sanitizeAction, detectLanguage   ← shared with the server
  src/client      ChatClient (fetch + SSE), framework-independent
  src/react       useChat, ChatPanel, ChatWidget
  src/embed       universal <script> build (React bundled, Shadow DOM)        → dist/embed/chatbot-embed.js
  src/types.ts, src/engine, src/components/ChatbotOverlay.tsx   legacy 1.x surface

packages/server   (@triple-h/chatbot-server — Node only)
  app.ts            routes, CORS/origin policy, auth, rate limit, SSE
  chat-service.ts   the pipeline every chat route uses
  projects.ts       project registry (projects.json), public info
  providers/        mock · ollama · openai-compatible · http (legacy-talk | json | sse-text | openai-stream)
  embeddings/       mock (hash) · ollama · openai-compatible
  rag/              chunking, RRF, BuiltinRetriever, HttpRetriever, KnowledgeStore interface
  storage/          ConversationStore interface; postgres.ts (durable); memory.ts (demo only)
  attachments/      AttachmentStorage interface; LocalDiskAttachmentStorage; text extraction
  db/               migrator, migrations/*.sql, migrate + seed commands
  fixtures/         fictional demo documents

apps/showcase     Vite app on 127.0.0.1:4310 (uses the package's TypeScript sources through the "source" condition)
```

The workspace has only three packages. Provider, RAG and storage adapters are folders inside the server, not separate
packages, because they share a lifecycle and are configured together. Each sits behind an interface (`ChatProvider`,
`Retriever`/`KnowledgeStore`, `ConversationStore`, `AttachmentStorage`), so a deployment can replace one without
forking the others.

## One chat turn

1. `POST /v1/projects/:id/chat/stream`. The `onRequest` hook checks the origin against the project's list.
   `withProject` then resolves the project, checks the bearer token if required, reads the user header, and applies
   the rate limit.
2. `ChatService.run`:
   - loads or creates the conversation (scoped to project and user) and checks the attachments;
   - reads the last `historyMessages` messages and saves the user message;
   - creates the assistant message with status `interrupted` and emits `start`.
3. Retrieval:
   - **builtin:** embed the query, then run pgvector cosine search, full-text AND search and full-text OR search,
     merged by reciprocal rank fusion;
   - **http:** call the project's own search endpoint;
   - if retrieval fails, the answer goes ahead without knowledge and a warning is logged.
4. `buildPrompt` assembles the project prompt, the rules, the CONTEXT and ATTACHMENTS (marked as data, not
   instructions), the history and the user message.
5. The provider streams back. Text becomes `token` events. Actions go through `sanitizeAction` and become `action`
   events. When the client disconnects, the request is aborted and the provider call stops.
6. The answer is saved as `complete`, `interrupted` or `error`, and `done` or `error` is emitted.

## Persistence

| Mode | Set by | Durable | Shown as |
|---|---|---|---|
| `postgres` | `CHATBOT_STORAGE=postgres` with `DATABASE_URL` | yes | `persistence: { mode: "postgres", durable: true }`; UI badge "Saved" |
| `memory` | `CHATBOT_STORAGE=memory`, or `npm run dev` without a `.env` | **no** | a startup warning, `durable: false`, UI badge "Demo memory: not saved", showcase banner |

In PostgreSQL mode the server refuses to start if the database is unreachable or migrations are pending. It never
falls back to memory on its own.

Schema changes go through versioned migrations: `NNN_name.sql` files, a `schema_migrations` table and an advisory
lock.
- Vectors use the dimension-less `vector` type, with `embedding_model` stored on every row, so several models can
  coexist.
- Search is exact (a sequential scan per project and model). An ANN index per model is listed as remaining work.

## Decisions

- **Fastify + pg, without an ORM:** a small dependency surface and SQL that is easy to review.
- **SSE over WebSockets:** answers are one-way streams; SSE works through proxies and is easy to consume from Node.
- **One project registry file:** projects are configuration, not code. Adding an application needs no code change.
- **2.0.0 is a major version:** removing generated-code execution breaks the 1.x action contract (see MIGRATION.md).
- **Built-in RAG is a baseline:** projects with mature RAG (Digital Twin) keep it and connect through the `http`
  retriever.
