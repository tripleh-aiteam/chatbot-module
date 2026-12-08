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
| `GET /v1/projects/:id/conversations` | — | `{ conversations: Conversation[] }` for this user |
| `POST /v1/projects/:id/conversations` | `{ title? }` | `201 Conversation` |
| `GET /v1/projects/:id/conversations/:cid/messages` | — | `{ messages: Message[] }`, oldest first; `404` if the conversation belongs to someone else |
| `POST /v1/projects/:id/chat` | `ChatRequest` | `ChatResponse { conversationId, message, actions? }` |
| `POST /v1/projects/:id/chat/stream` | `ChatRequest` | `text/event-stream` of the events below |
| `POST /v1/projects/:id/attachments` | multipart, field `file` | `201 AttachmentRef { id, name, contentType, sizeBytes, textExtracted }` |
| `POST /v1/projects/:id/documents` | `{ sourceId?, title, text, url?, visibility?, users?, groups? }` | `201 DocumentInfo`. Private unless `visibility` says otherwise and the caller may share. The source id is scoped to the caller's namespace. Built-in RAG only; browsers need `allowBrowserIngest`. |
| `GET /v1/projects/:id/documents` | — | `{ documents: DocumentInfo[] }`: only what the caller may read |
| `GET /v1/projects/:id/documents/:docId` | — | `DocumentInfo` with `preview`; access is re-checked on every open (404 otherwise) |
| `PATCH /v1/projects/:id/documents/:docId/access` | `{ visibility, users?, groups? }` | `DocumentInfo`; grant, revoke or publish (owner or manager only) |
| `DELETE /v1/projects/:id/documents/:docId` | — | `204` (owner or manager only) |
| `POST /v1/projects/:id/search` | `{ query }` | `{ results: Citation[] }`, filtered by the caller's permissions before top-k |

`DocumentInfo` fields: `id`, `sourceId`, `title`, `url?`, `visibility` (`private`, `restricted`, `project` or
`unclassified`), `owned`, `canManage`, `grants?` (owner or manager only), `chunks?`, `updatedAt?` and `preview?`.

`Citation` gains `documentId?` (built-in documents) and `available?`. In `GET …/messages`, `available: false`
with an empty snippet means the caller can no longer read that source. The stored answer text is kept.

`ChatRequest` fields:

- `message`: required, at most 8,000 characters.
- `conversationId`: optional. Omit it to start a new conversation.
- `attachmentIds`: optional, at most 5.
- `language`: `"en"`, `"ko"` or `"auto"`.
- `context`: optional. Only non-sensitive page context, for example `{ path }`.
- `useKnowledge`: optional boolean.

## Stream events

Events usually arrive in this order: `start`, `citations?`, `token*`, `action*`, then `done` or `error`.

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
| `ui_command` | `command`, `params?`, `label?` | `command` must match `[a-z][a-z0-9_]{0,63}`. Only hosts that registered a handler react to it. |
| `suggest_replies` | `replies` (up to 6 strings) | — |

The server and the client both pass every action through `sanitizeAction`. Anything else is dropped, including the
1.x `script` action. Hosts only show actions as buttons and never run them by themselves.

## Message status

The assistant message is created with status `interrupted` when an answer starts. It becomes `complete` when the
answer ends normally, or `error` when the provider fails. It stays `interrupted` if the client disconnects. A server
crash therefore never leaves an answer marked as complete when it was not.

## One answer at a time per conversation (client queue)

- The server streams one answer per request. A conversation's turns are meant to run in order.
- The React hook (`useChat`, and so `ChatPanel`, `ChatWidget` and the embed) lets the user keep typing while an
  answer streams. Each new message is **queued** in the client and sent after the current answer ends, in order, on
  the same conversation.
- The queue holds 10 messages by default (`maxQueue`). Queued messages can be removed; "New chat" clears them.
- Stop cancels only the current answer.
- After a 401 the queue pauses until Reconnect. Queued messages were never sent, so sending them afterwards
  repeats nothing.
- Headless clients that want the same behaviour await each `stream()` before starting the next one.

## Legacy 1.x routes

These routes are stateless. The 1.x `agentId` is used as the project id.

- `POST /chatbot/talk`: `TalkRequest` in, `TalkResponse` out.
- `POST /chatbot/talk/stream`: OpenAI-style SSE, ending with `data: [DONE]`.
- `GET /chatbot/version`
