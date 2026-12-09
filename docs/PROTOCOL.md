# Protocol v2

The TypeScript source of truth is [packages/chatbot/src/protocol/index.ts](../packages/chatbot/src/protocol/index.ts).
Every path is relative to the backend's base URL.

## Headers

| Header | Direction | Meaning |
|---|---|---|
| `authorization: Bearer …` | request | Verified projects: a short-lived user JWT, or a project-scoped service key from a server. See [SECURITY.md](SECURITY.md). |
| `x-chatbot-on-behalf-of`, `…-roles`, `…-groups` | request | Server-to-server delegation with a service key only. Refused from browsers (Origin present). |
| `x-chatbot-user` | request | **Demo projects only** (development). Unverified; ignored by verified projects. |
| `content-type: application/json` | request | JSON bodies. Uploads use `multipart/form-data`. |
| `www-authenticate: Bearer` | response | Sent with every 401. |

## Errors that concern identity

| Status | `error.code` | Client behaviour |
|---|---|---|
| 401 | `unauthenticated`, `token_expired`, `invalid_user` | Get a new token. Read requests may be retried once; **chat requests are never retried automatically**. |
| 403 | `not_a_member`, `forbidden`, `browser_ingest_disabled` | Do not retry; the identity is valid but not allowed. |
| 404 | `not_found`, `document_not_found` | Missing, or not readable by this caller (the two cases are not distinguished). |
| 503 | `auth_unavailable`, `knowledge_unavailable` | Retryable later; the server failed closed. |

## Endpoints

| Method and path | Body | Answer |
|---|---|---|
| `GET /v1/health` | — | `{ status, version, protocol: "2", persistence: { mode, durable }, projects: [ids], auth: { environment, demoProjects } }` |
| `GET /v1/projects/:id` | — | `ProjectInfo`: name, greeting, suggestions, features (`streaming`, `rag`, `attachments`, `persistence`), provider kind and model, `auth: { mode: "demo" \| "verified" }`. Never prompts, URLs or keys. Needs no credential. |
| `GET /v1/projects/:id/me` | — | `Identity { subject, tenantId, projectId, roles, groups, method, demo }` as verified by the server |
| `GET /v1/projects/:id/me/usage` | — | `UsageReport { day, user: { requests, inputTokens, outputTokens }, budget: { dailyTokensPerUser?, remainingForUser? } }`: the caller's own token use today (UTC), 2.7 |
| `GET /v1/projects/:id/app?lang=en|ko` | — | `AppInfo { menu, tools }`: the pages and tools **this user** may use (2.8, empty when the project declares no `app`). See [ACTIONS.md](ACTIONS.md) |
| `GET /v1/projects/:id/conversations?q=&limit=` | — | `{ conversations: Conversation[] }` for this user, newest first. `q` (2.4, at most 200 characters) searches titles and message text; `limit` 1–200, default 50 |
| `GET /v1/projects/:id/conversations/:cid` | — | `Conversation` (2.4, owner only) |
| `PATCH /v1/projects/:id/conversations/:cid` | `{ title }` | `Conversation` (2.4, owner only); `400 invalid_title` |
| `POST /v1/projects/:id/conversations/:cid/branch` | `ConversationBranchRequest` | `201`/`200 ConversationBranchResponse` (2.4); see [Conversation branches](#conversation-branches-24) |
| `POST /v1/projects/:id/conversations` | `{ title?, clientRequestId? }` | `201 Conversation`. With `clientRequestId`, a repeat returns the same conversation (`200`). |
| `GET /v1/projects/:id/conversations/:cid/messages` | — | `{ messages: Message[] }`, oldest first; `404` if the conversation belongs to someone else |
| `GET /v1/projects/:id/conversations/:cid/export?format=json\|markdown` | — | The conversation as a download (2.3, owner only); see [Export and deletion](#export-and-deletion-23) |
| `DELETE /v1/projects/:id/conversations/:cid` | — | `ConversationDeleteResponse` (2.3, owner only); see [Export and deletion](#export-and-deletion-23) |
| `POST /v1/projects/:id/chat` | `ChatRequest` | `ChatResponse { conversationId, message, actions? }`. Goes through the queue; `409 conversation_paused` when the conversation is paused. |
| `POST /v1/projects/:id/chat/stream` | `ChatRequest` | `text/event-stream` of the events below. Goes through the queue (first event `queued`). Closing it does **not** stop the answer. |
| *queue endpoints* | | see [Message queue](#message-queue-22) below |
| `POST /v1/projects/:id/attachments` | multipart, field `file` | `201 AttachmentRef { id, name, contentType, sizeBytes, textExtracted, reading? }`. `reading` (2.6): `{ status: read\|not_read\|failed, reason?, format?, pages?, pagesRead?, chars?, truncated?, ocr? }` (see FILES.md). `415 type_not_allowed`, `415 type_mismatch` (bytes do not match the type; not stored), `413` over the size limit. |
| `POST /v1/projects/:id/documents` | `{ sourceId?, title, text, url?, visibility?, users?, groups? }` | `201 DocumentInfo`. Private unless `visibility` says otherwise and the caller may share. The source id is scoped to the caller's namespace. Built-in RAG only; browsers need `allowBrowserIngest`. |
| `GET /v1/projects/:id/documents` | — | `{ documents: DocumentInfo[] }`: only what the caller may read |
| `GET /v1/projects/:id/documents/:docId` | — | `DocumentInfo` with `preview`; access is re-checked on every open (404 otherwise) |
| `PATCH /v1/projects/:id/documents/:docId/access` | `{ visibility, users?, groups? }` | `DocumentInfo`; grant, revoke or publish (owner or manager only) |
| `DELETE /v1/projects/:id/documents/:docId` | — | `204` (owner or manager only) |
| `POST /v1/projects/:id/search` | `{ query }` | `{ results: Citation[] }`, filtered by the caller's permissions before top-k |

`DocumentInfo` fields: `id`, `sourceId`, `title`, `url?`, `visibility` (`private`, `restricted`, `project` or
`unclassified`), `owned`, `canManage`, `grants?` (owner or manager only), `chunks?`, `updatedAt?` and `preview?`.

`Citation` gains `documentId?` (built-in documents) and `available?`; 2.5 adds `location?: { page?, section? }` and
`effectiveAt?` (YYYY-MM-DD). `checkCitations(text, citations)` in the protocol package lists the `[n]` markers of an
answer as `cited`, `unknown` (no such source) and `unused` ([RAG.md §4](RAG.md#4-citation-check)).

`POST …/documents` accepts `effectiveAt` (2.5, optional, YYYY-MM-DD, else `400 invalid_effective_at`). An answer whose
message cannot fit the model's context window fails with the error code `input_too_large`. In `GET …/messages`, `available: false`
with an empty snippet means the caller can no longer read that source. The stored answer text is kept.

`ChatRequest` fields:

- `message`: required, at most 8,000 characters.
- `conversationId`: optional. Omit it to start a new conversation.
- `attachmentIds`: optional, at most 5.
- `language`: `"en"`, `"ko"` or `"auto"`.
- `context`: optional. Only non-sensitive page context, for example `{ path }`.
- `useKnowledge`: optional boolean.

## Stream events

Events usually arrive in this order: `queued`, `start`, `citations?`, `token*`, `action*`, then `done` or `error`.
`queued` (2.2) carries `{ conversationId, itemId, position, clientSubmissionId, created }`: the request became a
queue item and waits for earlier messages of the conversation.

```
event: start
data: {"conversationId":"…","userMessageId":"…","messageId":"…","provider":"mock","model":"mock-1"}

event: citations
data: {"citations":[{"index":1,"sourceId":"memo-12","title":"Lease memo","snippet":"…","score":0.03}]}

event: token
data: {"delta":"The notice period "}

event: action
data: {"action":{"type":"navigate","to":"/memos/12","label":"Open the memo"}}

event: done
data: {"messageId":"…","finishReason":"stop","usage":{"inputTokens":120,"outputTokens":42}}
```

`error` carries `{ code, message, retryable }`. The message is meant for users. Upstream details are logged on
the server and never sent.

A request that is invalid before streaming starts (an empty message, an unknown project, a refused origin) gets a
normal JSON error: `{ "error": { "code", "message", "retryable" } }`.

## Actions

| Type | Fields | Allowed |
|---|---|---|
| `navigate` | `to`, `external?`, `label?` | Internal paths start with `/` (not `//`). External links must use `http` or `https`. |
| `ui_command` | `command`, `params?`, `label?`, `run?` (`client` | `server`, 2.8), `confirm?` (2.8) | `command` must match `[a-z][a-z0-9_]{0,63}`. Only hosts that registered a handler react to it, except `run: "server"`, which the panel runs through the server. |
| `suggest_replies` | `replies` (up to 6 strings) | — |

The server and the client both pass every action through `sanitizeAction`. Anything else is dropped, including the
1.x `script` action. Hosts only show actions as buttons and never run them by themselves.

## Message status

| Status | Meaning |
|---|---|
| `streaming` | The answer is being generated (or its outcome is not known yet). Never sent to the model as history. |
| `complete` | Finished normally. |
| `cancelled` | Stopped by the user. The partial text is kept and shown as stopped. |
| `interrupted` | The run was lost after the model call started (server shutdown or crash, lost lease). The outcome is unknown; it is **not** regenerated automatically. |
| `error` | The provider or the evidence check failed, or the answer exceeded the time limit (`time_limit`, default 5 minutes). |

A completed answer also carries its `actions` (sanitized when generated, and again when read), so every view of the
conversation — a reload, another tab — shows the same buttons. 2.2+, migration 004.

Answers are created as `streaming` with provenance `unknown`. A crashed run therefore never leaves an answer marked
`complete`, and its partial text is never sent to the model as history.

## Message queue (2.2)

The server owns the queue. Order, Stop, failures and recovery are decided and stored by the API (PostgreSQL in
`postgres` mode; in `memory` mode the same rules apply but nothing survives a restart, and `QueueSnapshot.durable`
is `false`). Clients only display it.

### Endpoints

All need the caller's own conversation; another user's or tenant's conversation id gets `404`, as if it did not
exist. `BASE` is `/v1/projects/:id/conversations/:cid`.

| Method and path | Body | Answer |
|---|---|---|
| `GET BASE/queue` | — | `QueueSnapshot` |
| `POST BASE/queue` | `{ clientSubmissionId, message, attachmentIds?, language?, context?, useKnowledge? }` | `201 { item, created: true, snapshot }`; a repeat of the same key and content: `200 { item, created: false, snapshot }` (the original); same key, other content: `409 idempotency_conflict`; full: `429 queue_full` |
| `PATCH BASE/queue/items/:itemId` | `{ message, attachmentIds?, version }` | `QueueItem`. Only while `queued`: `409 stale_version` or `409 not_pending` otherwise. |
| `DELETE BASE/queue/items/:itemId?version=N` | — | `QueueItem` (now `cancelled`); same `409`s |
| `POST BASE/queue/clear` | `{ upToPosition? }` | `{ cancelled, snapshot }`. Cancels waiting items (up to that position, so messages another tab queued after it stay). |
| `POST BASE/queue/stop` | — | `QueueSnapshot`. Cancels the running answer (if any) and pauses (`stopped`). |
| `POST BASE/queue/resume` | — | `QueueSnapshot`. Ends the pause; skips items still waiting for a decision. Needs an unexpired token. |
| `POST BASE/queue/items/:itemId/retry` | `{ version }` | `QueueSnapshot`. A failed or interrupted item runs again as a new attempt (`attempts + 1`, linked to the previous run), in its original place. |
| `POST BASE/queue/items/:itemId/skip` | `{ version }` | `QueueSnapshot`. Leaves the item as it is and continues with the next one. |
| `GET BASE/events` | — | `text/event-stream` of conversation events (below) |

`clientSubmissionId`: 1–100 characters `[A-Za-z0-9._:-]`, generated **once** per message by the client and reused on
every retry. It is scoped to tenant, project, owner and conversation. Duplicates sent at the same moment are resolved
atomically: one `201`, the others `200` with the same item.

### Snapshot

```ts
QueueSnapshot {
  conversationId, version, limit, durable,
  state: "idle" | "running" | "paused",
  pauseReason?: "stopped" | "failed" | "auth_required" | "recovery",
  pauseMessage?,                       // user-facing explanation
  pending: QueueItem[],                // queued, in order
  active?: { item, runId, messageId?, text, cancelRequested },   // text = the answer so far
  attention: QueueItem[],              // failed / interrupted items waiting for Retry or Skip
  authValidUntil?,
}
QueueItem { id, conversationId, clientSubmissionId, position, state, content, attachmentIds, version, attempts,
            userMessageId?, answerMessageId?, error?: { code, message }, needsDecision, createdAt, updatedAt }
```

Item states: `queued`, `running`, `completed`, `failed`, `cancelled`, `interrupted`. The conversation state
(`idle`, `running`, `paused`) is stored separately from the items.

### Events (`GET BASE/events`)

```
id: s12
event: snapshot
data: { …QueueSnapshot… }

event: run.started    data: {"runId","itemId","userMessageId","messageId"}
event: run.citations  data: {"runId","messageId","citations":[…]}
event: run.token      data: {"runId","messageId","offset":0,"delta":"The notice "}
event: run.action     data: {"runId","messageId","action":{…}}
event: run.finished   data: {"runId","itemId","messageId","state":"completed"}
event: auth_expired   data: {}
event: conversation.deleted  data: {"conversationId"}
```

- The first event is always a snapshot. After every change another snapshot follows.
- There is no replay. A client that reconnects gets a fresh snapshot, whose `active.text` holds the answer so far.
  `run.token.offset` lets it drop text it already has (`applyToken` in the client), so nothing is shown twice.
- `auth_expired` is sent, and the stream ends, when the token that opened it expires. Reconnect with a new token.
- `conversation.deleted` (2.3) is sent, and the stream ends, when the conversation is deleted, by its owner in any tab
  or by retention. **Do not reconnect**: the conversation is gone, and every request for it now returns `404`.
  `ChatClient.watch` stops by itself with status `closed`.
- Closing the stream changes nothing on the server.

### Lifecycle

1. **Submit:** the item is stored as `queued` with the next position.
2. **Claim:** when the conversation is `idle` and has no running item, a worker claims the first `queued` item
   atomically, marks it `running` and starts a run with a lease.
3. **Start checks:** the worker checks again the owner's identity snapshot, project membership, the authorization
   window (see SECURITY.md), the attachments and, through retrieval, the current document permissions.
4. **Generation:** tokens are published live and checkpointed with the heartbeat.
5. **Finish:** `completed` and the next item may start automatically. `failed` or `interrupted` pauses the
   conversation until Retry, Skip or Resume. `cancelled` (Stop) pauses it until Resume.

### Guarantees and what is not guaranteed

- At most one running answer per conversation, across tabs, processes and workers (a unique index on running
  runs, plus row locks).
- Items start in submission order; an item starts only after the previous one finished.
- A stale worker cannot write: every write after the claim is fenced by run id, worker id and `running` state.
- **At-most-once generation per attempt, not exactly-once delivery.** If a run is lost **after** the model call
  started, the item becomes `interrupted` and the conversation pauses (`recovery`): the outcome is unknown, so it is
  never regenerated without a user decision. If it is lost **before** the model call, it is put back in the queue
  automatically (nothing was generated).
- Retry is an explicit new attempt, linked to the previous run.

### Disconnect, close, Stop, shutdown, provider failure

| Event | Server effect |
|---|---|
| Network drop / event stream closed | Nothing. The answer continues; the client resynchronizes from a snapshot. |
| Tab closed | Nothing. Waiting messages are still answered, in order. |
| Stop | The running answer becomes `cancelled` (partial text kept); the conversation pauses `stopped`; nothing starts until Resume. |
| Graceful server shutdown (SIGTERM / SIGINT) | Running answers become `interrupted` (`server_shutdown`); their conversations pause `recovery`. Waiting items stay `queued`. |
| Crash / kill | After the lease expires (30 s), another process (or the restarted one) marks the run lost: `interrupted` + `recovery` if the model call had started, otherwise requeued. |
| Provider failure | `failed` with a user-safe error; the conversation pauses `failed`. Details stay in the server log. |
| Sign-in expired before the next item | The conversation pauses `auth_required`; Resume needs a valid token. |
| Conversation deleted (2.3) | Waiting items are deleted and never start; a running answer is aborted and its result discarded (late writes fail their fence); streams get `conversation.deleted`. Text already sent to the provider is not recalled. |

## Export and deletion (2.3)

Full semantics: [DATA_LIFECYCLE.md](DATA_LIFECYCLE.md).

**`GET BASE/export?format=json|markdown`** (default `json`). The answer is `200` with
`content-disposition: attachment; filename="chatbot-conversation-YYYY-MM-DD-xxxxxxxx.json|md"`,
`cache-control: no-store` and `x-content-type-options: nosniff`. Errors are `400 invalid_format`,
`404 conversation_not_found` (also for other users and tenants) and `413 export_too_large` (more than 5,000 messages
or 20 MiB; never cut short).

`ConversationExport` (JSON):

```jsonc
{
  "format": "triple-h-chatbot.conversation-export", "version": 1, "exportedAt": "…",
  "notices": { "attachments": "…", "actions": "…", "citations": "…", "modelInput": "…" },
  "conversation": { "id", "projectId", "title", "createdAt", "updatedAt" },
  "queue": { "state", "pauseReason?" },
  "messages": [{
    "id", "role", "status", "content", "createdAt",
    "citations?": [{ "index", "title", "sourceId", "url?", "available", "snippet?" }],  // snippet only while available
    "attachments?": [{ "id", "name", "contentType", "sizeBytes", "contentIncluded": false }],
    "recordedActions?": [{ "inert": true, "action": { … } }],
    "error?": { "code", "message" }
  }],
  "unansweredSubmissions": [{ "position", "state", "content", "attachments", "createdAt", "error?" }]
}
```

The export includes no tokens, keys, storage paths, extracted file text, provider configuration or retrieval
internals. Exporting does not change what future answers may use as model input.

**`DELETE BASE`**:

```json
{ "conversationId": "…", "deleted": true, "alreadyDeleted": false, "stoppedAnswers": 0, "attachmentsDeleted": 1, "attachmentsKept": 0 }
```

- The owner's repeat returns `alreadyDeleted: true`.
- Everyone else gets `404 conversation_not_found`, whether the conversation exists, never existed, or was already
  deleted.
- Attachment files are removed shortly after the call by the server's clean-up worker. Attachments that another of the
  owner's conversations still links are kept (`attachmentsKept`). Knowledge documents are never deleted.

## Conversation branches (2.4)

Editing a sent message or asking for a new answer never rewrites history. The server creates a **new** conversation
with copies of every message before the chosen user message; the client then submits the edited (or the same) text
there through the normal queue.

**`POST BASE/branch`** body:

```jsonc
{ "fromMessageId": "…",              // a user message of this conversation
  "kind": "edit" | "regenerate",
  "sourcePending": "keep" | "cancel", // required only while the original has waiting messages
  "title": "…",                       // optional; default: the original's title
  "clientRequestId": "…" }            // optional; a repeat returns the same branch with 200
```

Answer (`201` when created, `200` for a repeat):

```jsonc
{ "conversation": { …, "branchedFrom": { "conversationId", "messageId", "kind" } },
  "copiedMessages": 4,
  "cancelledInSource": 0,
  "source": { "content": "the chosen message's text", "attachments": [ … ] } }
```

- Copies keep their text, status, time, citations and recorded actions. An answer that was still streaming is copied
  as `interrupted`. The chosen message and everything after it are not copied.
- The original is never changed. Its waiting messages never move: with `keep` they keep running there, with `cancel`
  they are removed. Without a choice the answer is `409 source_has_pending`, and nothing has changed.
- Errors: `400 invalid_message_id | invalid_kind | invalid_source_pending | invalid_request_id | not_a_user_message`,
  `404 conversation_not_found | message_not_found` (also for other users and tenants), `409 request_conflict`.

## Models, fallback and budgets (2.7)

Details: [PROVIDERS.md](PROVIDERS.md).

- **`Message.answeredBy`** (assistant messages, 2.7 and later): `{ provider, model?, fallback }`. `fallback: true`
  means a backup model answered because the main one was not available. Older messages do not have it.
- **`429 budget_exceeded`** (not retryable): the user's or the project's daily token budget is used up. It resets at
  midnight UTC.
  - Queued chat: the turn ends with this error.
  - `POST …/chat` and the 1.x route: the request is refused.
  - The model is not called.
- **New provider error codes** (in `error` events and failed turns, retryable):
  - `upstream_first_token_timeout` and `upstream_idle_timeout`.
  - `no_eligible_provider` (not retryable): every configured model was skipped.

## Application actions (2.8)

Details: [ACTIONS.md](ACTIONS.md). `BASE` = `/v1/projects/:id/conversations/:cid/messages/:mid/actions/:index`,
where `:index` is the action's position in the assistant message's `actions`.

| Route | Body | Answer |
|---|---|---|
| `POST BASE/check?lang=` | — | `ActionCheck { allowed: true, action, run? }`, checked with the caller's roles **now**. `403 action_not_allowed` when no longer allowed |
| `POST BASE/run` | `{ confirmed?: boolean }` | `ActionRunResult { status: "done" | "failed", message?, error?, alreadyRun? }`. Server tools only (`400 not_a_server_tool`); `409 confirmation_required` when the tool asks first and `confirmed` is not true |

- Only the conversation's owner: anyone else gets `404 conversation_not_found`.
- `404 message_not_found` or `action_not_found`; `400 invalid_action` when a stored action no longer validates.
- A run happens at most once per action. A repeated `run` returns the first outcome with `alreadyRun: true`; a run
  still in progress gives `failed` / `tool_started`.
- Run error codes: `tool_refused` (the application said 401/403), `tool_failed_<status>`, `tool_outcome_unknown`
  (timeout: it may have run), `tool_unreachable`.

### Changes in 2.8.1

- `GET …/app` also returns `toolCalling: "all" | "some" | "none"`: whether the project's models can be given tools.
- Conversation export: each `recordedActions[]` entry may carry `outcome: { status: "done" | "failed" | "unknown",
  message?, error?, at }`. `unknown` means a run started and never finished. It may or may not have happened.

## Voice (2.9)

Details: [VOICE.md](VOICE.md).

| Route | Body | Answer |
|---|---|---|
| `POST /v1/projects/:id/transcriptions?language=en\|ko` | the raw recording; `Content-Type: audio/webm\|ogg\|mp4\|wav…`; optional `x-audio-duration-ms` | `TranscriptionResult { text, language?, durationMs?, durationVerified, container, codec, service: { kind, location } }` |

- **The text is for the user to review.** Nothing is stored and no message is sent. Send it as an ordinary message
  (`submit`) if the user chooses to.
- `ProjectInfo.features.voice?: VoiceInfo`:
  - `transcription?`: service, location, maxSeconds, maxBytes, formats, and `simulatedFaults` (development only);
  - `speech`: mode and `localVoicesOnly`.
- `UsageReport.user.audioSeconds`.
- **Errors:**
  - `404 voice_not_enabled`;
  - `413 audio_too_large`;
  - `415 unsupported_audio` (the type is not audio, or does not match the bytes);
  - `400 malformed_audio`;
  - `422 audio_too_long` / `audio_too_short`;
  - `429 transcription_busy` / `rate_limited` / `budget_exceeded`;
  - `504 transcription_timeout`;
  - `502 transcription_failed`;
  - `503 transcription_unavailable`.
  - None of them is retried by the client.
- **Client:** `ChatClient.transcribe(bytes, { contentType, language?, durationMs?, signal? })` takes a `Blob`,
  `ArrayBuffer` or `Uint8Array`. An abort through `signal` cancels it.
- **CORS:** `x-audio-duration-ms` is an allowed request header.

## Legacy 1.x routes

These routes are stateless. The 1.x `agentId` is used as the project id.

- `POST /chatbot/talk`: `TalkRequest` in, `TalkResponse` out.
- `POST /chatbot/talk/stream`: OpenAI-style SSE, ending with `data: [DONE]`.
- `GET /chatbot/version`
