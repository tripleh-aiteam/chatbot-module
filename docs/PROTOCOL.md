# Protocol v2

The TypeScript source of truth is [packages/chatbot/src/protocol/index.ts](../packages/chatbot/src/protocol/index.ts).
Every path is relative to the backend's base URL.

## Headers

| Header | Direction | Meaning |
|---|---|---|
| `x-chatbot-user` | request | The host application's user id (`[\w.@:+-]{1,128}`). Identification only, not authentication. |
| `authorization: Bearer …` | request | Required for projects with `auth.kind = "bearer"` |
| `content-type: application/json` | request | JSON bodies. Uploads use `multipart/form-data`. |

## Endpoints

| Method and path | Body | Answer |
|---|---|---|
| `GET /v1/health` | — | `{ status, version, protocol: "2", persistence: { mode, durable }, projects: [ids] }` |
| `GET /v1/projects/:id` | — | `ProjectInfo`: name, greeting, suggestions, features (`streaming`, `rag`, `attachments`, `persistence`), provider kind and model. Never prompts, URLs or keys. |
| `GET /v1/projects/:id/conversations` | — | `{ conversations: Conversation[] }` for this user |
| `POST /v1/projects/:id/conversations` | `{ title? }` | `201 Conversation` |
| `GET /v1/projects/:id/conversations/:cid/messages` | — | `{ messages: Message[] }`, oldest first; `404` if the conversation belongs to someone else |
| `POST /v1/projects/:id/chat` | `ChatRequest` | `ChatResponse { conversationId, message, actions? }` |
| `POST /v1/projects/:id/chat/stream` | `ChatRequest` | `text/event-stream` of the events below |
| `POST /v1/projects/:id/attachments` | multipart, field `file` | `201 AttachmentRef { id, name, contentType, sizeBytes, textExtracted }` |
| `POST /v1/projects/:id/documents` | `{ sourceId?, title, text, url? }` | `201 { documentId, chunks, sourceId }`. Built-in RAG only; server-to-server by default. |
| `POST /v1/projects/:id/search` | `{ query }` | `{ results: Citation[] }` |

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

## Legacy 1.x routes

These routes are stateless. The 1.x `agentId` is used as the project id.

- `POST /chatbot/talk`: `TalkRequest` in, `TalkResponse` out.
- `POST /chatbot/talk/stream`: OpenAI-style SSE, ending with `data: [DONE]`.
- `GET /chatbot/version`
