# Integration guide — `@triple-h/chatbot` 2.x

The module is an independent product. This guide shows how an application plugs in; the full list of what an
application must supply is in [docs/CONSUMER_CONTRACT.md](docs/CONSUMER_CONTRACT.md). The demo projects in
`packages/server/projects.json` (`example-workspace`, `example-docs`, `example-records`, `example-meetings`) are
FICTIONAL host applications.

Adding the chatbot to a project takes four steps. Choose the step 2 option that matches what the project has today.

## 1. Register the project

Add an entry to `packages/server/projects.json`, or to your own file named by `CHATBOT_PROJECTS_FILE`:

```json
{
  "id": "your-project",
  "name": "Your application",
  "greeting": { "en": "Ask me about your documents.", "ko": "문서에 대해 물어보세요." },
  "suggestions": ["Summarise the latest memo"],
  "systemPrompt": "You are the research assistant inside {project}. Never present answers as legal advice.",
  "allowedOrigins": ["http://127.0.0.1:3000"],
  "provider": { "kind": "mock" },
  "rag": { "kind": "builtin", "topK": 4 },
  "attachments": { "enabled": true, "allowedTypes": ["text/plain", "application/pdf"] },
  "auth": {
    "kind": "verified",
    "tenant": "acme",
    "jwt": { "issuer": "https://login.example.com/", "audience": "triple-h-chatbot", "algorithms": ["RS256"], "jwksUrl": "https://login.example.com/.well-known/jwks.json" }
  },
  "knowledge": { "ingestRoles": ["contributor", "admin"], "publishRoles": ["admin"] },
  "historyMessages": 12,
  "rateLimitPerMinute": 60
}
```

- **`id`:** lowercase letters, digits and dashes. Browsers send it in the URL. It is not secret and it is not proof
  of membership.
- **`allowedOrigins`:** the exact page origins allowed to call this project. `"*"` is refused. Requests from any
  other origin get `403`. Server-to-server calls send no `Origin` header and are not affected. Origins are not
  identity.
- **`auth` (required):**
  - `verified` with `jwt` for end users, and/or `services` for your backend (server-to-server, optional
    delegation);
  - `{ "kind": "demo" }` for local development demos only.
  - See [docs/SECURITY.md](docs/SECURITY.md).
- **`knowledge`:** the roles that may add documents, publish them project-wide, or manage others' project-wide
  documents.
- **Secrets:** any value written as `"env:NAME"` or `"file:path"` is read from the server's environment or a mounted
  file. Never write keys into the file.
- **`allowBrowserIngest`:** browsers may manage documents only when this is `true`; otherwise it is
  server-to-server only.

The server validates the file at start and exits with a clear message if anything is wrong.

## 2. Choose where answers come from

### Option A: the reference server does everything (project starting from zero)

Use `"provider": { "kind": "ollama" | "openai-compatible" | "mock" }` and `"rag": { "kind": "builtin" }`.
- Conversations, messages, attachments and knowledge are stored in PostgreSQL.
- Add knowledge server-to-server:

  ```bash
  curl -X POST http://127.0.0.1:4311/v1/projects/law-agent/documents \
    -H 'content-type: application/json' -H "authorization: Bearer $CONNECTOR_KEY" \
    -d '{"sourceId":"memo-12","title":"Lease memo","text":"…","visibility":"restricted","groups":["legal"]}'
  ```

- **Visibility.** New documents are `private` unless `visibility` says otherwise and the caller may share.
- **Replacing.** Re-sending the same `sourceId` replaces the caller's own document only. Another user or connector
  with the same `sourceId` gets a separate document.

### Option B: keep the project's existing backend (FastAPI or anything HTTP)

The project's own model code, prompts and RAG stay where they are. The reference server forwards each turn and turns
the answer into v2 stream events.

| `provider.format` | The project's endpoint receives | and returns |
|---|---|---|
| `legacy-talk` | a 1.x `TalkRequest` (`query`, `language`, `agentId`, `history`) | a 1.x `TalkResponse` JSON (`reply`, optional `action`). Use this for existing 1.x backends such as VIP. |
| `json` | the generic body: `projectId`, `conversationId`, `userId`, `message`, `language`, `history`, `citations`, `context` | JSON. The reply is at `replyPath` (default `reply`); optional actions are at `actionsPath`. |
| `sse-text` | the generic body | SSE. Each `data:` line is a text delta; `event: action` carries an action; `event: done` ends the stream. |
| `openai-stream` | an OpenAI chat-completions body (`model`, `messages`, `stream: true`) | OpenAI-style SSE |

To use the project's existing search but the server's model, set
`"rag": { "kind": "http", "url": …, "resultsPath": …, "map": { … } }`. Its results become numbered citations.

**Verified projects** add `identity` to each HTTP adapter.
- The upstream receives a short-lived assertion signed by the chatbot server (never the user's own token). It must
  verify the assertion and filter by its own permissions before ranking.
- Add `accessCheckUrl` so that earlier answers stay usable while their sources stay readable.
- The contract is in [docs/SECURITY.md §4](docs/SECURITY.md#4-upstream-delegation-contract-http-rag-and-http-provider).

See [examples/projects.adapters.example.json](examples/projects.adapters.example.json) for fictional example hosts (local models + own search, an existing FastAPI backend, a 1.x backend, an OpenAI-compatible gateway, and a
server-to-server host). [examples/fastapi-adapter/main.py](examples/fastapi-adapter/main.py) is a minimal FastAPI
example service with both endpoints; `npm run test:examples` runs the adapters against it. Field names in the
examples are placeholders: a real application's API decides them.

### Option C: speak the v2 protocol directly

A backend can implement [docs/PROTOCOL.md](docs/PROTOCOL.md) itself, and the client and UI will work unchanged.

## 3. Choose a provider

| `provider.kind` | Settings | Notes |
|---|---|---|
| `mock` | `delayMs` (default 15) | Deterministic and offline, no key needed. Says plainly that no model was called. |
| `ollama` | `model`, `baseUrl` (default `OLLAMA_URL` or `http://127.0.0.1:11434`), `options` | Local or company model server. |
| `openai-compatible` | `baseUrl` (ending in `/v1`), `model`, `apiKey: "env:…"`, `extraBody` | OpenAI, vLLM, OpenClaw Gateway, LM Studio, Ollama `/v1`. |
| `http` | see option B | Existing project backends |

Embeddings for the built-in store are set with `rag.embeddings`:
- `{ "kind": "mock" }`: the default. Deterministic hashing, for demos and tests only.
- `{ "kind": "ollama", "model": "bge-m3" }`
- `{ "kind": "openai-compatible", … }`

Every vector records its embedding model. Searches only compare vectors from the same model, so changing models
never mixes vectors. Re-ingest the documents after a change.

## 4. Put the chat on the page

**React:**

```tsx
import { ChatWidget, ChatPanel } from "@triple-h/chatbot/react";

<ChatWidget
  baseUrl={import.meta.env.VITE_CHATBOT_API}
  projectId="your-project"
  // a short-lived user token from YOUR sign-in; forceRefresh=true means "the last one was rejected"
  getToken={({ forceRefresh }) => auth.getAccessToken({ audience: "triple-h-chatbot", forceRefresh })}
  onAuthRequired={() => auth.showSignIn()}
  language="ko"
  onAction={(a) => (a.type === "navigate" && !a.external ? (router.push(a.to), true) : false)}
  commands={{ open_settings: () => router.push("/settings") }}
/>
```

- `ChatPanel` takes the same props and fills its container.
- `useChat` gives you the state and lets you draw your own UI.
- Actions only ever appear as buttons. Nothing runs until the user clicks:
  - `navigate` goes to `onAction` or a safe default;
  - `ui_command` runs only a handler you registered in `commands`.

**Any page:** copy `packages/chatbot/dist/embed/chatbot-embed.js` (built by `npm run build -w @triple-h/chatbot`) into
the page's static files, then follow [examples/embed.html](examples/embed.html). It renders inside a Shadow DOM, so
page CSS cannot break it.

**Headless:** `ChatClient` from `@triple-h/chatbot/client`. Two styles:

- one question, one streamed answer: `client.stream(…)` — [examples/headless-node.mjs](examples/headless-node.mjs);
- the message queue (several messages, answered in order by the server, even after the script exits):
  [examples/headless-queue.mjs](examples/headless-queue.mjs).

```ts
import { ChatClient, applyToken, newId } from "@triple-h/chatbot/client";

const client = new ChatClient({ baseUrl, projectId: "your-project", getToken });
const { id: cid } = await client.createConversation("Memo review", newId()); // idempotent creation
const view = client.watch(cid, {
  onEvent: (e) => {
    if (e.event === "snapshot") renderQueue(e.data);                       // authoritative state
    if (e.event === "run.token") text = applyToken(text, e.data.offset, e.data.delta) ?? text; // never twice
  },
  onAuthRequired: () => showSignIn(),                                       // then watch() again
});
// one key per message, generated once: a retry with the same key never creates a second answer
await client.submit(cid, { clientSubmissionId: newId(), message: "Summarise the memo" });
await client.submit(cid, { clientSubmissionId: newId(), message: "And the risks?" });
// controls: stopQueue, resumeQueue, retryQueued, skipQueued, editQueued, removeQueued, clearQueue
view.close(); // only stops watching; the server keeps answering
```

**Installing the package in another repository:** while it is not published to a registry, either:
- add it as a workspace or `file:` dependency on `…/chatbot-module/packages/chatbot` and run its build; or
- run `npm pack -w @triple-h/chatbot` and install the `.tgz` it produces.

### Voice (optional, 2.9)

1. **The project offers it:**

```json
"voice": { "transcription": { "kind": "whisper-http", "url": "env:STT_URL", "model": "base", "location": "local" } }
```

   - Use `{ "kind": "mock" }` while developing.
   - A remote service also needs `"allowRemote": true`, and is refused under `providerPolicy.localOnly`.

2. **The host turns it on:**
   - React: `<ChatPanel voice />`;
   - embed: `mount({ …, voice: true })` or `data-voice="on"`;
   - headless: `client.transcribe(bytes, { contentType: "audio/webm", language: "ko" })`, then show the text before
     sending it.

3. **The page must be secure:** https, or localhost during development. A surrounding iframe needs
   `allow="microphone"`.

Transcripts are never sent automatically. Read-aloud uses the browser's voices, which are not guaranteed to work
offline. Details: [docs/VOICE.md](docs/VOICE.md).

## Users and sign-in

- **Verified projects.** The client calls `getToken` before each request and sends `Authorization: Bearer …`.
  - React: `getToken` prop. Headless: `new ChatClient({ getToken })`. Embed: `mount({ getToken })`, or
    `data-token-function="myFn"` naming a global function.
  - After a 401 the panel shows **Reconnect**; it never re-sends a chat message by itself.
  - Conversations, messages, attachments and private documents are separated per tenant, project and verified
    user.
- **Server-rendered hosts.** These can instead call the API from their backend with a service key and
  `x-chatbot-on-behalf-of`.
- **Demo projects** (development only). The page passes `userId`, which is sent as the unverified `x-chatbot-user`
  header and labelled "Demo identity" in the UI.
- **Typing while an answer streams (2.2).** Users may keep sending while an answer is generated. The **server**
  keeps the messages in order and answers them one at a time, even if the tab closes. The panel lists them with
  their position and lets the user edit or remove a waiting message, Clear, Stop and Resume, and Retry or Skip after
  a failure. Stop and failures pause the conversation until the user decides; nothing is repeated on its own.
  Tabs of the same user and conversation show the same state. See
  [docs/PROTOCOL.md](docs/PROTOCOL.md#message-queue-22).
  - `queue.maxPending` in the project config sets the limit (1–100, default 10).
  - With token sign-in, pass `userId` as well if you want each user's last conversation remembered separately in
    the browser (`persistConversation`, default on). It is only a storage key; the server identifies the user from
    the token.

Read [docs/SECURITY.md](docs/SECURITY.md) before exposing the API beyond loopback.

## Legacy 1.x hosts

- Existing `<ChatbotOverlay config={…}>` integrations keep working, and their backend keeps its `/chatbot/*` routes.
- To move a 1.x host to the reference server, register its `agentId` as a project. The server answers
  `POST /chatbot/talk`, `POST /chatbot/talk/stream` (openai-stream) and `GET /chatbot/version` statelessly.
- See [MIGRATION.md](MIGRATION.md) for the upgrade steps.
