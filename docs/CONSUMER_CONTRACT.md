# What a consuming application must supply

`@triple-h/chatbot` is an **independent product**. It knows nothing about any particular application: no
application routes, identity setup, database schema or business rules are built into the shared code. An
application (a "consumer") plugs in through the configuration and adapters below.

Every consumer so far is **future work**. The module is verified with fictional projects, fictional users and
clearly labelled example services (see "Verification levels").

## Verification levels

The checklist and the PR label every capability claim with exactly one of these. They are never merged into one claim.

| Label | Meaning |
|---|---|
| **Adapter-tested** | Works end to end against a fake or example service that ships with this repository and is labelled as such: the fictional dev IdP (`scripts/dev-idp.mjs`), the FAKE upstream (`scripts/fake-upstream.mjs`), the example FastAPI service (`examples/fastapi-adapter`), in-test gateways. |
| **Real-local-model-tested** | Called a real model running locally (Ollama) in `npm run test:live`. |
| **Real-cloud-provider-tested** | Called a real hosted model provider. **None so far.** The `openai-compatible` adapter has only been tested against fake gateways. |
| **External-consumer-tested** | Installed from the packed tarballs into fictional apps outside the repository (`npm run external:check`). |
| **Not tested** | Implemented or documented, but not exercised by a test. |

**Verified against a real consuming application** is a further level: the same contract works against that
application's identity provider, search service and backend. **No application has reached it yet.** Each application
is a separate integration task.

## 1. Project registration (always)

One entry in a projects file (`CHATBOT_PROJECTS_FILE`), validated at startup. See [INTEGRATION.md](../INTEGRATION.md#1-register-the-project).

| Field | The consumer decides |
|---|---|
| `id`, `name`, `description`, `greeting` (en/ko), `suggestions`, `systemPrompt` | Identity of the assistant inside the application. |
| `allowedOrigins` | The application's browser origins. Nothing else may call the API from a browser. |
| `auth` | See §2. `demo` is development-only. |
| `provider` | See §4. |
| `rag` | See §3. |
| `attachments` | On or off, allowed types. |
| `knowledge` | Which roles may add documents and publish them project-wide (built-in knowledge). |
| `queue.maxPending` | Waiting messages per conversation (1–100, default 10). |
| `historyMessages`, `rateLimitPerMinute` | Context length and abuse limits. |

Secrets are never written in the file: `"env:NAME"` and `"file:path"` values are read on the server only.

## 2. Identity (who is asking)

Pick one, or both:

- **Users' tokens (browsers, apps, headless):** a JWT from the application's identity provider.
  - The consumer supplies: `issuer`, `audience`, the allowed `algorithms`, and a `jwksUrl` or `publicKey`.
  - Claim names, if not the defaults: `claims: { tenant, projects, roles, groups }`. Membership of the project
    comes from the `projects` claim (default `chatbot_projects`).
  - Client side: a `getToken({ forceRefresh })` callback (React prop, `ChatClient` option, embed
    `getToken` / `data-token-function`). Keep tokens short-lived (5–15 minutes).
- **The application's backend calls the API for its users:** a service entry with project-scoped keys
  (`auth.services`) and the `x-chatbot-on-behalf-of` headers. Refused from browsers.

Details: [SECURITY.md §1](SECURITY.md#1-identity-who-is-asking).

## 3. Knowledge (search / RAG)

- **`builtin`:** the module stores the documents (PostgreSQL + pgvector) with private / restricted / project
  visibility. The consumer supplies the documents (`POST …/documents`, or the seed tooling) and an embedding model
  (`rag.embeddings`: `ollama`, `openai-compatible`, or the `mock` hash for tests).
- **`http`:** the application keeps its own search service. It must implement:
  - `POST <url>` with `{ query, top_k }` (field names configurable: `queryField`, `topKField`) returning results at
    `resultsPath`, mapped with `map { sourceId, title, snippet, url, score }`;
  - optionally `POST <accessCheckUrl>` with `{ source_ids }` returning `{ accessible: [...] }`, so earlier answers
    stay usable only while their sources are readable;
  - for per-user data: verify the chatbot's **signed assertion** (`identity.mode = "signed-assertion"`) and apply
    its **own** permissions before ranking. The user's browser token is never forwarded.
  - Contract: [SECURITY.md §4](SECURITY.md#4-upstream-delegation-contract-http-rag-and-http-provider).
  - Working example: [examples/fastapi-adapter/main.py](../examples/fastapi-adapter/main.py).
- **`none`:** no knowledge.

## 4. Model provider

| `provider.kind` | The consumer supplies |
|---|---|
| `ollama` | `baseUrl`, `model`, optional `options` (local models) |
| `openai-compatible` | `baseUrl`, `model`, `apiKey: "env:…"` (any OpenAI-style gateway) |
| `http` | the application's own answer endpoint: `url`, `format` (`json`, `sse-text`, `openai-stream`, `legacy-talk`), reply/actions paths, and `identity` as in §3 |
| `mock` | nothing (development and tests) |

## 5. Storage

The module owns its storage: `CHATBOT_STORAGE=postgres` with `DATABASE_URL` (migrations in
`packages/server/src/db/migrations`, run with `npm run db:migrate`), or `memory` for demos. It never reads or
writes the application's database. Attachments go to `CHATBOT_ATTACHMENTS_DIR`.

### 5a. Data lifecycle (2.3)

The module implements export, owner deletion, file clean-up and retention ([DATA_LIFECYCLE.md](DATA_LIFECYCLE.md)).
The consumer decides:

- **The retention policy** per project (`retention` in the projects file), and who activates it
  (`chatbot-server retention activate`). Nothing expires until it is activated.
- **What to tell users**: deletion stops generation but cannot recall text already sent to the model provider. Choose
  providers and agreements accordingly.
- **Backups and logs**: their own retention, and the restore procedure, which must re-apply the deletion ledger
  (DATA_LIFECYCLE §7).
- **UI**: the panel's Conversation menu is on by default. Hide it with `conversationControls={false}` if the
  application offers its own controls through `ChatClient.exportConversation` and `deleteConversation`.

Whether this satisfies a particular law or contract is the consumer's assessment. The module does not certify
compliance.

## 6. Navigation and tools (actions)

Answers may carry actions. They are sanitized on the server and in the client, stored with the answer, and shown
as **buttons**; nothing runs until the user clicks.

| Action | What the consumer supplies |
|---|---|
| `navigate` (`to`, `external?`) | `onAction(action)` returning `true` when the application handled it (for example its router). Otherwise: internal paths use `location.assign`, external `http(s)` links open in a new tab. |
| `ui_command` (`command`, `params?`) | `commands: { name: (params) => … }`. Only registered names run; unknown commands do nothing. |
| `suggest_replies` | nothing (shown as reply chips). |

Where actions come from: the model provider (`http` backends can return them; see the FastAPI example) or the
mock provider in development.

## 6a. Voice (optional, 2.9)

Voice is off unless the project configures `voice` **and** the host turns it on (`voice` prop, `mount({ voice })` or
`data-voice="on"`). Details: [VOICE.md](VOICE.md).

| The consumer supplies | Why |
|---|---|
| A secure page (https, or localhost during development) | Browsers give the microphone only to secure pages |
| `allow="microphone"` on any iframe around the chat, and no `Permissions-Policy` blocking it | Otherwise recording is refused |
| A transcription service decision: `mock` for development, or a Whisper-compatible service with `location` stated (and `allowRemote` for a remote one) | Recordings go only where the project says; under `localOnly` never to a remote service |
| The service key as `env:` / `file:` on the server | Keys never reach the browser |
| A speech decision: browser voices (may be online), local voices only, or off | Browser voices are not guaranteed to stay on the device |

A headless consumer sends bytes with `client.transcribe(...)` and shows the text to its user before sending it.

## 7. Putting it on a page

Install from the packed tarballs: [QUICKSTART.md](QUICKSTART.md). Verified outside the repository with fictional apps
(`npm run external:check`).

- React: `ChatPanel`, `ChatWidget` or `useChat` from `@triple-h/chatbot/react`.
- Any page: the universal embed (`chatbot-embed.js`, Shadow DOM) — [examples/embed.html](../examples/embed.html).
- Headless: `ChatClient` — [examples/headless-node.mjs](../examples/headless-node.mjs),
  [examples/headless-queue.mjs](../examples/headless-queue.mjs).

## 8. Checklist for a real integration (future task, per application)

1. Identity provider facts: issuer, audience, JWKS URL, algorithms, claim names — or a service key for the
   application's backend.
2. If the application keeps its own search: implement the delegation contract (§3), including permissions before
   ranking and the access check, and map its sources to stable `sourceId`s with clear revocation rules.
3. Key custody: where the assertion signing key and service keys live, and how they rotate.
4. A production deployment with `CHATBOT_ENV=production` and no demo projects.
5. Run the module's review checks against the real services, and record the result as "verified against a real
   consuming application" for that application only.
