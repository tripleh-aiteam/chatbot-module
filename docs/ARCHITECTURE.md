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
  lifecycle/        export, deletion, file clean-up outbox, retention, deletion ledger, operator CLI (2.3)
  db/               migrator, migrations/*.sql, migrate + seed commands
  fixtures/         fictional demo documents

apps/showcase     Vite app on 127.0.0.1:4310 (uses the package's TypeScript sources through the "source" condition)
```

The workspace has only three packages. Provider, RAG and storage adapters are folders inside the server, not separate
packages, because they share a lifecycle and are configured together. Each sits behind an interface (`ChatProvider`,
`Retriever`/`KnowledgeStore`, `ConversationStore`, `AttachmentStorage`), so a deployment can replace one without
forking the others.

## One chat turn

Since 2.2 every turn goes through the conversation's queue, including the compatibility routes `/chat` and
`/chat/stream`.

1. `POST …/queue` (or `/chat/stream`). The `onRequest` hook checks the origin. `withPrincipal` resolves the
   project, verifies the identity and applies the rate limit. `QueueService.submit` validates the message and the
   attachments and stores a `queued` item (idempotent by `clientSubmissionId`).
2. `QueueWorker` (one per process) claims the next item of an idle conversation (see below) and calls
   `ChatService.runQueued`:
   - re-checks the owner's identity snapshot and membership, the authorization window and the attachments;
   - saves the user message and creates the assistant message as `streaming` (provenance `unknown`);
   - retrieves evidence **now**, with the current permissions (builtin: pgvector + full-text, merged by reciprocal
     rank fusion; http: the project's own search, fail closed);
   - `buildPrompt` assembles the project prompt, rules, CONTEXT and ATTACHMENTS (marked as data), history and the
     message. The assembled prompt is never stored;
   - marks the run `provider_started` durably, then calls the provider.
3. Tokens are published to the conversation's event subscribers (`run.token` with offsets) and checkpointed with the
   heartbeat. Actions go through `sanitizeAction`.
4. The worker finishes the run with a fenced write: `completed`, `cancelled`, `failed` or `interrupted`, and the
   answer message gets the same final status.

## Message queue

```
browser tabs / headless clients
   │  POST …/queue  (idempotent key)          GET …/events (SSE: snapshot + run.*)
   ▼                                           ▲
QueueService ── QueueStore (PostgreSQL | memory) ── QueueEvents (in-process) ◄── pg LISTEN chatbot_queue
                     ▲  claim / heartbeat / finish (fenced)
                QueueWorker (every API process) ──► ChatService.runQueued ──► retriever + provider
```

Tables (migration `003_message_queue.sql`):

- `conversation_queues`: one row per conversation; its state (`idle`, `running`, `paused`), pause reason, version
  and the owner's authorization window (`auth_principal` identity snapshot, `auth_valid_until`). Never a token.
- `queue_items`: tenant, project, owner, conversation, `client_submission_id`, fingerprint (sha-256 of content,
  attachments and options), position, state, content, version, attempts, error.
  `UNIQUE (conversation_id, position)` and `UNIQUE (tenant, project, owner, conversation, client_submission_id)`.
- `queue_runs`: one row per attempt (`attempt`, `previous_run_id`), with worker id, lease, heartbeat,
  `provider_started` and the cancel flag. The heartbeat also checkpoints the answer text into the `streaming`
  answer message. `queue_runs_one_active` is a partial unique index: one `running` run per conversation.

How it stays correct:

- **Atomic claim:** `FOR UPDATE SKIP LOCKED` on queued items of conversations whose queue is not paused and has no
  running run; the unique index is the last line of defence. Lock order everywhere: queue row → items → runs →
  messages, so operations do not deadlock.
- **No transaction is held during the model call.** Claim, heartbeat and finish are short transactions.
- **Lease and fencing:** the worker renews its lease with each heartbeat (default every 1.5 s, lease 30 s). Every
  later write checks `run id + worker id + state = running`; a worker that lost its lease cannot commit anything.
- **Recovery:** every tick, each process looks for expired leases of its projects. Lost before `provider_started`:
  the item is requeued (nothing was generated). Lost after: the item becomes `interrupted` and the conversation
  pauses `recovery` (no blind regeneration).
- **Notifications:** every committed change sends `pg_notify('chatbot_queue', …)`. Each process LISTENs and pushes
  new snapshots to its own SSE subscribers, so tabs connected to different processes see the same state. Tokens of
  a run are pushed live only by the process that runs it; the others see the checkpointed text in snapshots.
- **Limits:** `maxPending` per conversation (project `queue.maxPending`, default 10), `concurrency` per process
  (default 8), `maxActivePerOwner` across processes (default 3, advisory lock), `maxRunMs` per answer
  (default 5 min). These are `AppDeps.queue` options of `buildApp`.
- **Memory mode** implements the same `QueueStore` contract synchronously in one process. It is for demos and tests:
  a restart loses everything (`durable: false`).

What lives only in the client: drafts in the input box, the "sending" state of a request in flight, and the
dismissed notices. Everything else (order, pending list, Stop, pause, failures, recovery) comes from the server.

## Data lifecycle (2.3)

```
DELETE …/conversations/:cid ─► LifecycleService ─► LifecycleStore.deleteConversation   (one transaction)
                                 │                   locks: queue row → conversation → runs → attachments
                                 │                   deletes runs/items/messages/queue/conversation + unshared attachments
                                 │                   inserts conversation_deletions (ledger) + cleanup_jobs (outbox)
                                 │                   pg_notify('chatbot_queue', 'deleted:<cid>')
                                 ├─► QueueWorker.abortConversation (this process; others via LISTEN)
                                 ├─► QueueEvents.deleted ─► SSE `conversation.deleted`, stream ends
                                 └─► CleanupWorker.kick ─► AttachmentStorage.delete (retries with backoff)
RetentionScheduler ─► RetentionService.sweep (advisory lock, bounded batches) ─► same deleteById path
```

`Storage` has a `lifecycle: LifecycleStore` member next to `conversations`, `knowledge` and `queue`. Both
`createPostgresStorage` and `createMemoryStorage` provide it. The tables are in migration `005_data_lifecycle.sql`.
`conversations.updated_at` is the activity clock used by retention: the queue stores move it on submit, edit,
answer start and answer finish, never on reads. Details: [DATA_LIFECYCLE.md](DATA_LIFECYCLE.md).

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
  Commands (submit, Stop, Resume…) are plain HTTP requests, so each is authorized and idempotent on its own.
- **PostgreSQL as the queue (no Redis, no separate service):** the queue must commit atomically with the
  conversation's messages; row locks, a partial unique index and LISTEN/NOTIFY are enough at this scale.
- **Outbox for file deletion:** the database and the file storage cannot commit together, so the deletion
  transaction records the intent (`cleanup_jobs`), and a leased, idempotent worker carries it out.
- **One project registry file:** projects are configuration, not code. Adding an application needs no code change.
- **2.0.0 is a major version:** removing generated-code execution breaks the 1.x action contract (see MIGRATION.md).
- **Built-in RAG is a baseline:** applications with their own mature search keep it and connect through the `http`
  retriever.
