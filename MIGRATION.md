# Migration guide

- [2.8 -> 2.9: voice, and the 2.8.1 tool fixes](#28---29-voice-and-the-281-tool-fixes)
- [2.7 -> 2.8: application pages and actions](#27---28-application-pages-and-actions)
- [2.6 -> 2.7: providers, fallback and budgets](#26---27-providers-fallback-and-budgets)
- [2.5 -> 2.6: reading files](#25---26-reading-files)
- [2.4 -> 2.5: knowledge evidence, budget and citations](#24---25-knowledge-evidence-budget-and-citations)
- [2.3 -> 2.4: Markdown, branches, conversation list, layouts](#23---24-markdown-branches-conversation-list-layouts)
- [2.2 -> 2.3: conversation export, deletion and retention](#22---23-conversation-export-deletion-and-retention)
- [2.1 -> 2.2: server-side message queue](#21---22-server-side-message-queue)
- [2.0 -> 2.1: verified identity and document permissions](#20---21-verified-identity-and-document-permissions)
- [1.x -> 2.0](#migrating-from-1x-to-20)

## 2.8 -> 2.9: voice, and the 2.8.1 tool fixes

Semantics: [docs/VOICE.md](docs/VOICE.md); tool fixes in [docs/ACTIONS.md](docs/ACTIONS.md).

### Upgrade steps (PostgreSQL)

1. **Stop the API.**
2. **Install** the new server package. It adds no dependency.
3. **Migrate:** `DATABASE_URL=… npm run db:migrate`. Migration `011_voice_usage.sql` adds the column
   `usage_daily.audio_ms` (default 0).
4. **Start the API.**
5. **Update the clients** to `@triple-h/chatbot` 2.9.0. Do this only if you want voice; older clients keep working.

### Behaviour changes callers can see

- **Voice is off** unless a project adds `voice` and the host turns it on. Projects without `voice` do not change.
- **New route:** `POST …/transcriptions`. New `features.voice` and `usage.user.audioSeconds`. New CORS request
  header `x-audio-duration-ms`.
- **Exact comparisons:** usage totals now carry `audioMs` (server) and `audioSeconds` (`GET …/me/usage`). Update any
  test that compares those objects exactly.
- **Tool calling (2.8.1):**
  - `anthropic` and `gemini` providers now receive the project's tools;
  - mark a provider entry `"tools": false` if its model cannot use them;
  - `GET …/app` adds `toolCalling`;
  - tool schemas and the application block now count in the context budget, so a prompt near the window may keep
    slightly less history or evidence than in 2.8.0.
- **Export:** `recordedActions[].outcome` (2.8.1) records tool outcomes.
- **New subpath:** `@triple-h/chatbot/voice`, with the recorder and speech interfaces. It has no React and no
  server code.

## 2.7 -> 2.8: application pages and actions

Semantics: [docs/ACTIONS.md](docs/ACTIONS.md).

### Upgrade steps (PostgreSQL)

1. **Stop the API.**
2. **Install** the new server package. It adds no dependency.
3. **Migrate:** `DATABASE_URL=… npm run db:migrate`. Migration `010_action_runs.sql` adds the table `action_runs`.
   Its rows are deleted with their message.
4. **Start the API.**
5. **Update the clients** to `@triple-h/chatbot` 2.8.0, to get the re-check, the confirmation dialog and server
   tools.

### Behaviour changes callers can see

- **Nothing changes for a project without an `app` block.**
- **With `app`:**
  - the model is given tools;
  - offered buttons are limited to the user's pages and tools;
  - `navigate` to an outside address is refused.
- **A 2.7 panel against a 2.8 server:**
  - page buttons work as before;
  - a server tool's button goes to the host's `onAction`, where it does nothing unless the host handles it. Update
    the panel.
- **New routes:** `GET …/app`, `POST …/actions/:index/check` and `POST …/actions/:index/run`.
- **New error codes:**
  - `action_not_allowed`, `action_not_found`, `invalid_action`, `not_a_server_tool` and
    `confirmation_required`;
  - run results: `tool_refused`, `tool_failed_<status>`, `tool_outcome_unknown`, `tool_unreachable` and
    `tool_started`.

## 2.6 -> 2.7: providers, fallback and budgets

Semantics: [docs/PROVIDERS.md](docs/PROVIDERS.md).

### Upgrade steps (PostgreSQL)

1. **Stop the API.**
2. **Install** the new server package. It adds no dependency.
3. **Migrate:** `DATABASE_URL=… npm run db:migrate`. Migration `009_providers_usage.sql` adds:
   - an empty column, `messages.answered_by`;
   - a table, `usage_daily`.
4. **Start the API.**
5. **Update the clients** to `@triple-h/chatbot` 2.7.0 to get `myUsage()` and the "backup model" note. Older clients
   ignore `answeredBy`.

### Behaviour changes callers can see

- **Nothing changes for a project that adds no new settings.**
  - One provider, no retries, no budget.
  - The two default deadlines are the only new limits. The first piece of text must arrive within 120 s, then no
    pause may be longer than 60 s.
  - A local model that needs longer must set `timeouts` on its provider.
- **New errors:**
  - `upstream_first_token_timeout` and `upstream_idle_timeout`;
  - `no_eligible_provider`;
  - `429 budget_exceeded`, only when a `budget` is set.
- **New fields and routes:**
  - `Message.answeredBy` on new assistant messages.
  - The route `GET …/me/usage`.
- **Token use is now counted** for every answer in `usage_daily` (numbers only), whether or not a budget is set.
- **Base URLs of models** may now be `"env:NAME"` references.

## 2.5 -> 2.6: reading files

Semantics: [docs/FILES.md](docs/FILES.md).

### Upgrade steps (PostgreSQL)

1. **Stop the API.**
2. **Install** the new server package (it adds the `unpdf` dependency).
3. **Migrate:** `DATABASE_URL=… npm run db:migrate` (or `chatbot-server migrate`). Migration
   `008_attachment_reading.sql` adds one empty column, `attachments.reading`.
4. **Start the API.**
5. **Update the clients** to `@triple-h/chatbot` 2.6.0 to see reading status on attachment chips. Older clients ignore
   the new field.

### Behaviour changes callers can see

- **More types are accepted by default:**
  - `allowedTypes` now defaults to adding DOCX, XLSX and PPTX.
  - A project that lists `allowedTypes` itself is unchanged.
- **PDFs and Office files are now read** and given to the model (up to `attachments.maxChars`, default 20,000
  characters as before). Before 2.6 they were stored but not read.
- **Uploads whose bytes do not match their type are refused:** `415 type_mismatch`, and nothing is stored. Before 2.6
  they were stored.
- **Images are still not read** unless the project configures `attachments.ocr`. Each image is then marked
  `not_read` / `ocr_not_configured`.
- **New fields and options:**
  - `AttachmentRef.reading` appears on new uploads.
  - `POST …/documents` accepts `attachmentId`.
  - New errors: `404 attachment_not_found`, `422 attachment_not_readable`.

## 2.4 -> 2.5: knowledge evidence, budget and citations

Semantics: [docs/RAG.md](docs/RAG.md).

### Upgrade steps (PostgreSQL)

1. **Stop the API.**
2. **Migrate:** `DATABASE_URL=… npm run db:migrate` (or `chatbot-server migrate`). Migration `007_rag_evidence.sql`:
   - adds `documents.body` and `documents.effective_at`, and `chunks.section`, `chunks.page` and `chunks.heading`;
   - rebuilds the generated keyword column `chunks.tsv` and its index (the expression now includes the heading).
   - Existing passages keep their text; their new columns stay empty.
3. **Start the API.**
4. **Optional, recommended:** ingest your documents again so that passages get sections, pages and stored text.
   - Documents ingested before 2.5 have no stored text, so `chatbot-server reindex` lists them as `needs_ingest`.
   - After one new ingest, `reindex` can rebuild them whenever the embedding model changes.
5. **Update the clients** to `@triple-h/chatbot` 2.5.0 to see citation marks and source locations. Older clients ignore
   the new fields.

### Behaviour changes callers can see

- **The model gets more context than before:**
  - Passages are no longer cut to the 400-character preview.
  - Each model call is fitted to `context.window` (default 8,192 tokens). A model with a smaller window needs
    `context.window` set.
  - With long conversations, older turns are now left out instead of being sent and cut off by the model service.
- **Citations are limited to what fitted.** When a passage does not fit the budget, it is neither sent nor shown, so
  an answer can show fewer sources than `topK`.
- **Follow-ups search differently.** A short or referring follow-up is searched with the previous question. Set
  `retrieval.followUpQuery: false` to keep 2.4 behaviour.
- **Keyword search** ignores common English function words.
- **New errors and options:**
  - Error code `input_too_large` on the answer when a message cannot fit the window at all.
  - `rag.kind: "http"` services may return `text`, `page`, `section` and `effectiveAt`; map them with `rag.map`.

## 2.3 -> 2.4: Markdown, branches, conversation list, layouts

### Upgrade steps (PostgreSQL)

1. **Stop the API.**
2. **Migrate:** `DATABASE_URL=… npm run db:migrate` (or `chatbot-server migrate`). Migration
   `006_conversation_branches.sql` adds three empty columns to `conversations` and a check that they are set together.
   No existing row is changed.
3. **Start the API.** It refuses to start while a migration is pending.
4. **Update the clients** to `@triple-h/chatbot` 2.4.0. A 2.3 client keeps working against a 2.4 server; it just does
   not show the new controls.

### Behaviour changes callers can see

- Answers render as Markdown. Raw HTML in an answer is shown as text, never run. External images stay blocked unless
  the host passes `allowImage` (a function that approves each URL).
- Each message's text is inside `data-testid="chatbot-message-text"`. If your tests read the whole bubble, read this
  element instead: the bubble now also holds the Edit and Copy buttons.
- `GET …/conversations` returns at most 50 conversations unless `limit` (1–200) is given.
- Editing a sent message or pressing Regenerate opens a **new** conversation (a branch). The original stays as it was.
  To keep 2.3 behaviour (no edit or regenerate on sent messages), pass `messageControls={false}`.

### New options

| Option | Where | Default |
|---|---|---|
| `layout` | `ChatPanel`, embed | `"inline"` |
| `conversationList` | `ChatPanel`, embed | `true`: a column in `fullpage`, a drawer (☰) in the other layouts |
| `messageControls` | `ChatPanel`, embed | `true` |
| `theme.mode`, `theme.tokens` | `ChatPanel`, `ChatWidget`, embed | `"light"`, built-in tokens |
| `components`, `logo` | `ChatPanel` | built-in parts |
| `allowImage` | `ChatPanel`, embed | images blocked |

## 2.2 -> 2.3: conversation export, deletion and retention

2.3 adds export (JSON and Markdown), owner deletion, reliable file clean-up, an opt-in retention policy and a
deletion ledger for restores. Full semantics are in [docs/DATA_LIFECYCLE.md](docs/DATA_LIFECYCLE.md). Nothing is
deleted automatically after the upgrade: retention needs a policy in `projects.json` **and** an explicit operator
activation.

### Upgrade steps (PostgreSQL)

1. **Stop the API.**
2. **Migrate:** `DATABASE_URL=… npm run db:migrate` (or `chatbot-server migrate`). Migration
   `005_data_lifecycle.sql`:
   - adds `conversation_deletions` (the ledger: ids, times and reason, no content), `cleanup_jobs` (the file clean-up
     outbox), `retention_activations` and `retention_runs`;
   - adds indexes for retention and attachment links (`conversations(project_id, updated_at)`,
     `attachments(project_id, created_at)`, and GIN on `messages.attachment_ids` and `queue_items.attachment_ids`).
   No existing row is changed.
3. **Start the API.** It refuses to start while a migration is pending. The clean-up worker starts with it, and so
   does the retention schedule, which does nothing until a policy is activated.
4. **Update the clients** to `@triple-h/chatbot` 2.3.0 for the Export and Delete controls. Older clients keep
   working, but they do not know `conversation.deleted`. A 2.2 client watching a conversation that is deleted
   elsewhere reconnects, gets `404`, and shows its usual "not found" handling.

### Behaviour changes callers can see

- New endpoints: `GET …/conversations/:cid/export` and `DELETE …/conversations/:cid` ([PROTOCOL](docs/PROTOCOL.md#export-and-deletion-23)).
- New event `conversation.deleted` on `GET …/events`. The stream ends after it.
- `conversations.updatedAt` now means **last meaningful activity**. It moves on submit, edit, answer start and
  answer finish, not on reads, polling or exports. Retention measures age from it.
- Submitting to, or editing in, a conversation that was deleted at the same moment returns `404` instead of a
  database error.
- CORS exposes `content-disposition`, so browsers can read the export file name.
- `ChatPanel` shows a **Conversation ▾** menu (Export JSON, Export Markdown, Delete conversation…). Hide it with
  `conversationControls={false}` (React) or `conversationControls: false` (embed). Pass `onExport` to handle the file
  yourself instead of the browser download.

### Optional: retention

1. Add a `retention` block to a project ([DATA_LIFECYCLE §5](docs/DATA_LIFECYCLE.md#5-retention)). `enabled` must be
   an explicit boolean.
2. `chatbot-server retention plan --project <id>`: read the TOTAL.
3. `chatbot-server retention activate --project <id> --confirm <TOTAL>`.
4. Optional: `CHATBOT_RETENTION_INTERVAL_MINUTES` (default 60; `0` = run only from the command line).

Changing the policy later stops automatic deletion (`policy_changed`) until you plan and activate it again.

### Before any restore from backup

Export the deletion ledger first (`chatbot-server deletions export --out ledger.json`). After restoring, run
`chatbot-server deletions reapply --in ledger.json` before users are let in
([DATA_LIFECYCLE §7](docs/DATA_LIFECYCLE.md#7-restore-without-resurrection)).

### Custom storage implementations

`Storage` has a new required member, `lifecycle: LifecycleStore` (`packages/server/src/lifecycle/types.ts`).
`createPostgresStorage` and `createMemoryStorage` provide it. A custom `Storage` must implement it, or reuse one of
those. The contract is:

- deletion is one atomic step: the ledger entry and the clean-up jobs commit with the data;
- late queue writes fail after deletion;
- attachment ownership comes from stored links only.

The race tests in `packages/server/test/lifecycle.test.ts` are the reference.

### Memory mode

Export and delete work the same way. The ledger, the clean-up jobs and retention activations live only in process
memory, and the lifecycle command-line tools need PostgreSQL.

## 2.1 -> 2.2: server-side message queue

In 2.1 the queue lived in the browser tab: closing the tab lost it, and Stop and failures were decided by the
client. In 2.2 the server owns it (see [docs/PROTOCOL.md](docs/PROTOCOL.md#message-queue-22)). Nothing changes for
identity or document permissions.

### Upgrade steps (PostgreSQL)

1. **Stop the API** (Ctrl+C / SIGTERM). This is a 2.1 server, so it has no queue yet; nothing is lost.
2. **Migrate:** `DATABASE_URL=… npm run db:migrate`. Migration `003_message_queue.sql`:
   - adds the tables `conversation_queues`, `queue_items` and `queue_runs`;
   - adds `conversations.client_request_id` (idempotent conversation creation);
   - widens the message status check to `complete`, `streaming`, `cancelled`, `interrupted` and `error`.
   Existing messages keep their status; no existing row is rewritten.
   Migration `004_message_actions.sql` adds `messages.actions` (the sanitized actions of a completed answer, so a
   reload or another tab shows the same buttons). Nullable; existing rows are untouched.
3. **Start the API.** It refuses to start while a migration is pending, and never falls back to memory.
4. **Update the clients** to `@triple-h/chatbot` 2.2.0 (the `useChat`, `ChatPanel`, `ChatWidget` and embed all use
   the queue). Older clients keep working through `/chat` and `/chat/stream`, which now go through the queue.

### Behaviour changes callers can see

- `/chat/stream` emits `queued` before `start`. Closing the stream **no longer stops** the answer; call
  `POST …/queue/stop` to stop it.
- `/chat` and `/chat/stream` answer `409 conversation_paused` while a conversation is paused (after Stop, a failure,
  an expired sign-in or a restart). Resume, Retry or Skip it first.
- Answers are created as `streaming`, not `interrupted`; `cancelled` is a new final status.
- `useChat`: `send()` returns a promise of `SendResult`; `stop`, `reset`, `dequeue` and `clearQueue` are async;
  new `resume`, `retry`, `skip`, `editQueued`, `queueState`, `pauseReason`, `attention`, `connection`, `notice`.
  The `stream` option is ignored. `ChatTurn.status` adds `interrupted`.
- `ChatClient`: new `submit`, `queue`, `watch`, `editQueued`, `removeQueued`, `clearQueue`, `stopQueue`,
  `resumeQueue`, `retryQueued`, `skipQueued`, plus `applyToken` and `newId`.

### Restart behaviour

| What was happening | After a graceful stop (SIGTERM / Ctrl+C) | After a crash or kill |
|---|---|---|
| Messages waiting | still `queued`; answered after the restart, in order | same |
| An answer in progress | `interrupted` (`server_shutdown`); conversation paused `recovery` | after the 30 s lease: `interrupted` + `recovery` if the model had been called, otherwise put back in the queue |
| A paused conversation | stays paused | stays paused |

An interrupted answer is never regenerated on its own: the user (or an operator) chooses Retry or Skip.

### Recovery commands (operator)

Through the API, as the conversation's owner (`$BASE` = `…/v1/projects/<project>/conversations/<cid>`):

```bash
curl -s  "$BASE/queue" -H "authorization: Bearer $TOKEN"                                   # state, pending, attention
curl -sX POST "$BASE/queue/items/<itemId>/retry" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"version":N}'
curl -sX POST "$BASE/queue/items/<itemId>/skip"  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"version":N}'
curl -sX POST "$BASE/queue/resume" -H "authorization: Bearer $TOKEN"
```

Read-only inspection in PostgreSQL (`psql "$DATABASE_URL"`):

```sql
-- paused conversations and why
SELECT conversation_id, project_id, owner_subject, pause_reason, updated_at FROM conversation_queues WHERE state = 'paused';
-- running answers and their leases (an expired lease is recovered automatically within one tick)
SELECT id, conversation_id, worker_id, lease_until, provider_started FROM queue_runs WHERE state = 'running';
-- items waiting for a decision
SELECT id, conversation_id, state, attempts, error_code FROM queue_items WHERE decision_pending;
```

Do not edit these tables by hand while the API runs; use the endpoints, which keep versions, order and fencing
consistent.

### Demo projects renamed

The development demo projects in `packages/server/projects.json` are now clearly fictional example hosts:
`digital-twin` → `example-workspace`, `law-agent` → `example-docs`, `lrt` → `example-records`, `meeting-agent` →
`example-meetings`. The adapter examples were renamed the same way. A dev database seeded by 2.1 keeps the old
fictional rows under the old ids; nothing reads them. Run `npm run db:seed` to load the fixtures under the new ids.

### Memory mode

`CHATBOT_STORAGE=memory` has the same queue rules but nothing survives a restart. The UI badge and
`QueueSnapshot.durable: false` say so.

## 2.0 -> 2.1: verified identity and document permissions

2.1 closes four gaps in 2.0:
- users were identified only by an unverified header;
- every document was readable by everyone in the project;
- one user could overwrite another user's document by reusing its source id;
- HTTP adapters did not tell the upstream who was asking.

The server fails closed until each project says how its users are identified.

### Step 1: give every project an `auth` block (the server will not start without it)

Use one of these two shapes:

```jsonc
// development demo only (needs CHATBOT_ENV=development and CHATBOT_ALLOW_DEMO_AUTH=true)
"auth": { "kind": "demo" }

// anything shared or deployed
"auth": {
  "kind": "verified",
  "tenant": "acme",                         // optional: fixes the tenant
  "jwt": {
    "issuer": "https://login.example.com/",
    "audience": "triple-h-chatbot",
    "algorithms": ["RS256"],                // asymmetric only; required
    "jwksUrl": "https://login.example.com/.well-known/jwks.json"
  },
  "services": [                             // optional: your backend calling server-to-server
    { "id": "host-backend", "keys": "env:HOST_BACKEND_CHATBOT_KEY", "allowDelegation": true, "delegatedRoles": ["contributor"] }
  ]
}
```

The 2.0 kinds are refused with an error that points here:

| 2.0 | 2.1 replacement |
|---|---|
| `"auth": { "kind": "none" }` | `{ "kind": "demo" }` for local demos only |
| `"auth": { "kind": "bearer", "tokens": [...] }` | `services` (a project-scoped server-to-server key) or `jwt` for end users |

Tokens must carry `sub` and `exp`, and must list the project in `chatbot_projects` (claim names are configurable
under `jwt.claims`). See [examples/projects.adapters.example.json](examples/projects.adapters.example.json).

### Step 2: set the environment explicitly

- `CHATBOT_ENV` now defaults to **production**.
- On a development machine, add `CHATBOT_ENV=development` and `CHATBOT_ALLOW_DEMO_AUTH=true` to `.env` (see
  [.env.example](.env.example)). `npm run dev` sets both when they are missing and prints that it did.
- In production, leave both unset and have no demo projects.

### Step 3: run the database migration

`npm run db:migrate` applies `002_identity_permissions.sql`. It is conservative by design:

| Existing data | After 002 |
|---|---|
| conversations and attachments | moved to the subject `legacy-unverified:<old header>`: kept in the database, but no verified user can read them (a token's `sub` could equal an old header value) |
| the 7 fictional demo fixtures shipped in 2.0.0 (listed by id in the migration) | tenant `demo`, project-visible |
| every other document | `unclassified`: never retrieved, cited or opened |
| assistant answers with citations | provenance `unknown`: kept and shown, but withheld from future model input |

Test before production: `npm run verify` runs migration 002 on a fresh copy of a 2.0 schema with sample rows and
checks every row above.

### Step 4: classify legacy documents (operator)

```bash
npm run db:classify -- --list                       # what is unclassified
npm run db:classify -- --id <uuid> --tenant acme --visibility private --owner alice
npm run db:classify -- --id <uuid> --tenant acme --visibility restricted --owner alice --users bob --groups team-orion
npm run db:classify -- --id <uuid> --tenant acme --visibility project
```

- Nothing is classified automatically.
- Classify only what you can prove from the source system's own permissions, and keep the command output as your
  change record.
- Re-ingesting from the source system as the right owner is an alternative.

### Step 5: give clients a token callback

| Client | 2.0 | 2.1 |
|---|---|---|
| React `ChatPanel` / `ChatWidget` / `useChat` | `userId="…"` | `getToken={({ forceRefresh }) => mySession.chatbotToken(forceRefresh)}`, plus optionally `onAuthRequired` |
| headless `ChatClient` | `userId` | `getToken` (same signature) |
| embed `mount()` | `userId` | `getToken`, or `data-token-function="myGlobalFn"` for auto-mount |

- **`userId` is now demo-only.** With `getToken`, the `x-chatbot-user` header is not sent; for verified projects
  the server ignores it anyway.
- **Token lifetime.** The token is a short-lived user JWT from your own sign-in; 5–15 minutes is typical.
- **After a 401** the panel shows "Reconnect":
  - nothing is re-sent automatically;
  - the text that was not sent goes back into the input;
  - queued messages wait.

### Step 6: HTTP adapters of verified projects

Each `rag.kind = "http"` / `provider.kind = "http"` of a verified project needs `identity`:
- `{ "mode": "signed-assertion", "audience": "…", "alg": "ES256", "signingKey": "file:…" }`, plus the upstream
  changes in [docs/SECURITY.md §4](docs/SECURITY.md#4-upstream-delegation-contract-http-rag-and-http-provider);
- or an explicit `{ "mode": "none" }` for upstreams without per-user data.

Add `rag.accessCheckUrl` to keep earlier answers usable while their sources stay readable.

### API changes for direct callers

- 401 (sign in again) and 403 (not allowed) are now separate. Records you may not read return 404 (existence is
  not revealed).
- **New endpoints:**
  - `GET /v1/projects/:id/me`;
  - `GET`, `PATCH /access` and `DELETE` on `/documents/:docId`;
  - `GET /documents`.
- **`POST /documents`** answers with `DocumentInfo`, and new documents are private unless `visibility` says
  otherwise and the caller may share.
- **`/v1/health`** has `auth { environment, demoProjects }`; `ProjectInfo` has `auth { mode }`.
- **Citations** gain `documentId` and `available`.

---

# Migrating from 1.x to 2.0

2.0.0 is a major version. Most 1.x hosts need only the first two steps.

## 1. The package moved

| 1.x | 2.0 |
|---|---|
| repository root is the package | `packages/chatbot/` is the package (the root is now an npm workspace) |
| `dist/` committed to git | `dist/` is built (`npm run build -w @triple-h/chatbot`) and ignored by git |
| `"@triple-h/chatbot": "file:../chatbot-module"` | `"@triple-h/chatbot": "file:../chatbot-module/packages/chatbot"`, or install a tarball from `npm pack -w @triple-h/chatbot` |

The package name stays `@triple-h/chatbot`.

## 2. The `script` action was removed (breaking)

- 1.x let a backend send `{ type: "script", code }`, which `ChatbotOverlay` ran in the browser through
  `new Function` after asking for confirmation. Running generated code in the host page is not safe, so 2.0
  removes it:
  - the `script` variant is gone from `ActionDefinition`;
  - `ChatbotOverlay` ignores a `script` action and logs a warning;
  - the v2 protocol drops it in `sanitizeAction`.
- **What to do:** replace each script with a named command that the host already implements, and send
  `{ "type": "ui_command", "command": "export_report" }` (v2) or a `command` action (1.x overlay). The host registers
  the handler in `commands`.

## 3. Nothing else in the 1.x surface changed

The following keep their 1.x behaviour:
- `ChatbotOverlay`, `AgentConfig` and the other 1.x types;
- `ask`, `askStreaming`, `transcribe` and the `/chatbot/*` backend contract.

They are exported from the root (`@triple-h/chatbot`) as before.

## 4. Optional: move to the v2 platform

| From | To |
|---|---|
| `ChatbotOverlay` + a per-project `/chatbot/talk` backend | `ChatWidget` / `ChatPanel` from `@triple-h/chatbot/react` + the reference server |
| hand-written fetch to `/chatbot/talk` | `ChatClient` from `@triple-h/chatbot/client` |
| a copy of the chatbot inside each app | a `projects.json` entry per app |

A project can switch the UI first and keep its backend: register it with
`"provider": { "kind": "http", "format": "legacy-talk", "url": "…/chatbot/talk" }`. See [INTEGRATION.md](INTEGRATION.md).

Features not carried into v2 yet: voice input/output (`transcribe`, `speakReplies`), proactive messages and
perception hooks. They remain available through `ChatbotOverlay`.
