# Changelog — @triple-h/chatbot

Versioning follows [SemVer](https://semver.org):
- **MAJOR** (X.y.z) — breaking changes to AgentConfig / TalkResponse / required endpoints
- **MINOR** (x.Y.z) — new features, backward-compatible
- **PATCH** (x.y.Z) — bug fixes, no API change

## Stable API contract (1.x)

The following are **guaranteed stable** within the 1.x line. Changes that
break them are **major-version bumps** with deprecation warnings:

- `AgentConfig` interface (all fields)
- `AgentIntent` interface
- `AgentIdentity` interface
- `AgentTheme` interface
- `AgentKnowledgeBase` interface
- `ActionDefinition` union (all variants)
- `WorkflowStep` interface
- `ProcessStep` interface
- `ConversationTurn` interface
- `TalkRequest` / `TalkResponse` shape
- `<ChatbotOverlay config={...}>` props (`config`, `speakReplies`, `onAction`, `commands`, `className`)
- Backend endpoints: `POST /chatbot/talk`, `POST /chatbot/transcribe`, `POST /chatbot/perceive`, `POST /chatbot/proactive/emit`, `GET /chatbot/health`, `GET /chatbot/skill-suggestions`, `GET /chatbot/version`
- Window globals: `window.__chatbotPush`, `window.__chatbotPerceive`

## [2.9.0] — 2026-12-09

### Voice: record, check the transcript, send; read answers aloud. Also the Stage E fixes (2.8.1)

Details: [docs/VOICE.md](docs/VOICE.md). Migration: [MIGRATION.md](MIGRATION.md#28---29-voice-and-the-281-tool-fixes).

#### Tool calling and budgeting (2.8.1 fixes)
- **Anthropic and Gemini now pass tools** in their own formats:
  - Anthropic: `input_schema`, with streamed `tool_use` / `input_json_delta` joined;
  - Gemini: `functionDeclarations` / `parametersJsonSchema`, read back from `functionCall`.
  - Arguments that are not a JSON object are dropped, and every proposal is still sanitized and authorized.
- **`tools: false`** on a provider entry marks a model without tool calling:
  - it is given no tools;
  - the prompt says so;
  - `GET …/app` reports `toolCalling: all | some | none`.
- **The context budget counts the whole request:**
  - instructions and the application block;
  - tool schemas, also per fallback in its context-window check;
  - history, evidence, and the answer allowance (the larger of the project's and the provider's output limit).
- **Export** includes tool proposals with their outcomes (`done`, `failed`, `unknown`) as inert records.

#### Voice
- **Server:**
  - `voice` project config: transcription `mock` or `whisper-http` (local, or remote only with `allowRemote` and
    never under `localOnly`), and `speech`;
  - `POST …/transcriptions` checks identity before reading the body and recognises the container from the bytes
    (WAV, Ogg, WebM, MP4), with size and duration limits;
  - limits: one at a time per user, per-minute rate, project ceiling, daily audio budget;
  - a deadline, cancel on disconnect, and usage in audio seconds (migration 011);
  - no retries, audio in memory only, and no transcript in the logs;
  - simulated faults, development only.
- **Client:** `ChatClient.transcribe(...)` (headless, no browser API) and a new `@triple-h/chatbot/voice` subpath:
  - `BrowserAudioCapture` (MediaRecorder, type negotiated at run time, one recording at a time, limits, release on
    every exit);
  - `BrowserSpeechPlayer`, `prepareSpeechText`, `pickVoice`.
- **React panel and widget, `voice` prop:**
  - a mic button, a recording bar with elapsed and maximum time, Stop recording, Discard, Transcribing… and Cancel
    transcription;
  - the transcript goes into the message box, never sent by itself;
  - per-answer Read aloud / Stop speaking, and an auto-read switch (off by default);
  - en/ko text, 44 px touch targets and reduced motion;
  - late results dropped on switch, cancel or unmount.
- **Embed:** `voice` option and `data-voice="on"`.

#### Fixes found while testing
- The CORS preflight did not allow `x-audio-duration-ms`, so browsers could not send recordings (found by the
  Chrome e2e test).
- The elapsed time reset to 0:00 just after recording started.
- Auto-read missed answers whose id changed when they finished.
- The audio usage write was not awaited, so a quick second recording could pass the daily audio budget.

#### Review and tests
- Review section `#voice` (project `review-voice`):
  - 13 checks against the real API with real-format fixtures;
  - a chat with a real or SIMULATED microphone, and manual steps.
- Fixtures: fictional en/ko sentences spoken by Windows SAPI voices, plus the same audio recorded by Chrome
  (`scripts/record-voice-fixtures.mjs`).
- e2e `voice.spec.ts`: Chrome's simulated capture device, a speech stub, and a simulated permission refusal.
- An opt-in live test (`LIVE_WHISPER_URL`) with a WER/CER rubric. It was not run: no service is available.

## [2.8.0] — 2026-12-09

### Application pages and actions: menu registry, tools, re-checks, confirmation with exact values

Details: [docs/ACTIONS.md](docs/ACTIONS.md).

#### Server
- **`app` block in a project:** `menu` (pages with internal paths, optional roles) and `tools` (typed parameters,
  optional roles, `run: client | server`, `confirm`).
  - Checked when the project loads: duplicate ids, outside paths and server tools without a signed identity are
    refused.
- **The model may only ask.**
  - It is given `open_page` (only the pages this user may open) and the tools this user may use. Adapters:
    `openai-compatible`, `ollama` and `mock`.
  - Every request goes through the same sanitize-then-authorize step. A refused request offers no button.
  - Unknown or invalid parameters are refused.
- **A short application block in the system prompt:** the visible pages and tools, and the page the user is on.
- **Routes:**
  - `GET …/app`: what this user may use.
  - `POST …/messages/:mid/actions/:index/check`: re-checks with the user's roles **now**.
  - `POST …/actions/:index/run`: server tools only. It needs `{ "confirmed": true }` for tools that ask first.
- **Server tools run at most once.**
  - The run is claimed in `action_runs` first. A second request returns the first outcome (`alreadyRun`).
  - The call carries `Idempotency-Key` and a signed assertion with purpose `tool`.
  - A timeout is reported as `tool_outcome_unknown` and never re-run.
  - The application's own 401/403 is reported as `tool_refused`.
- Migration `010_action_runs.sql`.
- Projects without `app` behave as before. A project with `app` refuses `navigate` to outside addresses.

#### Client and React
- `ChatClient.appInfo()`, `checkAction()` and `runAction()`. In the protocol: `AppInfo`, `ActionCheck`,
  `ActionRunResult`, and `ui_command.run` / `confirm`.
- **The panel:**
  - checks every click with the server;
  - asks first with a dialog that lists every value exactly;
  - shows the result under the button (en/ko);
  - disables only the button being run.
  - Against an older server, page buttons still work.

#### Fixes
- Review page: the queue's manual steps were also shown under the knowledge, files and models chats. They are now
  shown only under the queue.

#### Review
- Local review section `#actions`:
  - project `review-actions` (a fictional "Brightleaf Desk");
  - the FAKE application endpoint `/tools` on the fake upstream, which verifies the assertion, keeps its own
    admin rule and answers each Idempotency-Key once.
- An e2e "actions UI" test.
- A live test with a real local model (`LIVE_TOOL_MODEL`, default `qwen3.5`). It is optional and not part of
  `verify`.

## [2.7.0] — 2026-12-09

### Models: fallback chain, native Anthropic and Gemini adapters, deadlines, budgets

Details: [docs/PROVIDERS.md](docs/PROVIDERS.md).

#### Server
- **Provider chain:** `fallbacks` (up to 4) after the project's provider.
  - A fallback is tried only before the first text, never in the middle of an answer.
  - `providerPolicy.retries` defaults to 0, so nothing is retried on its own, as before.
  - Cooldown after repeated failures, only while another provider is available.
  - A provider is skipped when the prompt does not fit its `contextWindow`.
- **Local data stays local:** a remote fallback is skipped for questions that carry retrieved knowledge or
  attachments, unless `providerPolicy.remoteFallbackWithContext` is set.
  - `providerPolicy.localOnly` refuses to load a project with any remote provider.
  - Every provider has a `location` (local or remote), with safe defaults per kind.
- **Deadlines:** `timeouts.firstTokenMs` (default 120 s) and `timeouts.idleMs` (default 60 s).
- **Native adapters `anthropic` and `gemini`.** Keys only as `env:` or `file:` references.
  - **Tested against fake servers only.** Never checked against the real services: no keys and no spending approval.
- **`maxOutputTokens`** per provider, passed on in each adapter's own form.
- **Token counting and daily budgets:**
  - `usage_daily` counts the provider's numbers, or estimates them.
  - `budget.dailyTokensPerUser` and `budget.dailyTokensPerProject` refuse with `429 budget_exceeded` before the model
    is called.
  - `GET …/me/usage`.
- **`Message.answeredBy`** records which model answered and whether it was a fallback.
- Migration `009_providers_usage.sql`.
- Model base URLs accept `env:` references.

#### Client and React
- `ChatClient.myUsage()`; `UsageReport` and `AnsweredBy` in the protocol.
- The panel notes "Answered by a backup model" (en/ko) when a fallback answered.

#### Fixes
- A queued turn refused for budget now reports `429 budget_exceeded` (not retryable) instead of a retryable 502. This
  was found while writing the tests.

#### Review
- Local review section `#providers`:
  - project `review-providers`: the main model is a real connection failure, fallback 1 is a FAKE cloud model on the
    fake upstream, fallback 2 is the mock;
  - project `review-budget`.
- An e2e "providers UI" test.

## [2.6.0] — 2026-12-09

### Reading files: PDF, Word, Excel, PowerPoint, OCR hook

Details: [docs/FILES.md](docs/FILES.md).

#### Server
- **PDF** through unpdf (PDF.js) in a worker thread with a deadline and heap limit; pages kept apart (form feeds), so
  the model sees `[page n]` and knowledge passages know their page. Password-protected, damaged, slow and text-less
  PDFs are reported, never fatal.
- **DOCX, XLSX, PPTX** with a built-in ZIP reader (limits against ZIP bombs) and entity-safe XML reading: Word
  headings and Excel sheet names become sections, slides become pages, Excel dates become `YYYY-MM-DD`.
- **Content check:** the first bytes must match the claimed type, otherwise `415 type_mismatch` and nothing is stored.
- **Reading status on every attachment** (`AttachmentRef.reading`: read / not_read / failed, reason, pages,
  truncation). Migration `008_attachment_reading.sql`.
- **Per-project limits:** `attachments.maxChars` (default 20,000), `attachments.pdf.maxPages`, `attachments.pdf.timeoutMs`.
- **OCR hook** (off by default): `attachments.ocr` sends images to an HTTP service; `location: "local" | "remote"` is
  required and recorded on each reading.
- **Knowledge from a file:** `POST …/documents` accepts `attachmentId` (only the uploader's own attachment).
- New dependency: `unpdf` 3.0.0 (MIT).

#### Client and React
- `AttachmentRef.reading`, `AttachmentReading`, `ReadingReason` in the protocol.
- Attachment chips show how each file was read (en/ko); a mismatched file shows a clear refusal.
- `ChatClient.addDocument({ attachmentId })`.

#### Review
- Local review section `#files` (project `review-files`) and the e2e "files UI" test; the FAKE upstream has `/ocr`.

## [2.5.0] — 2026-12-09

### Knowledge evidence, context budget, citation check and evaluation set

Details: [docs/RAG.md](docs/RAG.md).

#### Server
- **Migration `007_rag_evidence.sql`:**
  - `documents.body` (the text as ingested, for reindexing) and `documents.effective_at`;
  - `chunks.section`, `chunks.page` and `chunks.heading`; keyword search now also covers the title and section.
- **Passages know where they are:** section (nearest heading and its parent) and page (form feeds). A passage never
  spans two.
- **Full evidence for the model:** the model gets whole passages with title, location and effective date. People
  still get a 400-character preview. Upstream search services may return `text`, `page`, `section` and
  `effectiveAt` (`rag.map`).
- **Context budget per project** (`context.window`, `answerTokens`, `evidenceTokens`): evidence best-first, then
  attachments, then history newest-first. Cut parts are marked; citations match exactly what the model got. A message
  that cannot fit at all fails with the error code `input_too_large`.
- **Follow-up retrieval:** short or referring follow-ups are searched with the previous question
  (`retrieval.followUpQuery`, default on).
- **Instructions:** use only citation numbers that appear in the context; say when sources disagree and prefer the
  most recent effective date; an explicit "nothing found" note when the search found nothing.
- **Keyword search** ignores common English function words.
- **Citation check:** unknown numbers in an answer are logged (numbers only).
- **`chatbot-server reindex --project --tenant`:** rebuilds documents from their stored text, each in its own
  transaction; failures are isolated and reported by code.
- `POST …/documents` accepts `effectiveAt` (YYYY-MM-DD; `400 invalid_effective_at`).
- Mock provider, development fault `[badcite]`: the answer cites a number that was not given.

#### Client and React
- `Citation.location { page?, section? }` and `Citation.effectiveAt`; `checkCitations()` and `citationMarkers()` in
  the protocol.
- Citation markers in answers: known ones show the source title; unknown ones show as `[n?]` with a note.
- The source list shows page, section and effective date.
- `ChatClient.addDocument({ effectiveAt })`.

#### Evaluation
- `packages/server/eval/rag`: a fictional corpus with 20 development and 16 held-out questions (English and Korean;
  answerable, unanswerable, permission, conflict and follow-up questions).
- `npm run eval:rag` with a mock or real local embedder, and optionally real local answers.
- `rag-eval.test.ts` keeps the measured baseline and zero leaks in every test run.

#### Review
- Local review section `#rag`: locations, citation check, unknown citation, follow-up and permission filtering.
- The isolation and revocation checks now count only the document under test. An unrelated readable document that
  matched by chance (the mock embedder hashes words into 256 slots) failed one memory-mode run. The permission rule
  checked is unchanged.

## [2.4.0] — 2026-12-09

### Chat UI: Markdown, branches, conversation list, layouts and themes

#### Server
- **Migration `006_conversation_branches.sql`:** `conversations` gains `branched_from_conversation_id`,
  `branched_from_message_id` and `branch_kind` (`edit` or `regenerate`), all set or all empty. No existing row
  changes.
- **`GET …/conversations?q=&limit=`:** search over titles and message text (case-insensitive, at most 200
  characters), `limit` 1–200 (default 50).
- **`GET …/conversations/:cid`** and **`PATCH …/conversations/:cid`** `{ title }` (rename, 1–120 characters, control
  characters removed; renaming does not count as activity for retention).
- **`POST …/conversations/:cid/branch`:** editing a sent message or asking for a new answer creates a **new**
  conversation with copies of the messages before the chosen user message. The original never changes. Waiting
  messages in the original need an explicit `sourcePending: "keep" | "cancel"`, otherwise `409 source_has_pending`.
  Idempotent with `clientRequestId`.
- The mock provider answers a Markdown sample when asked for "markdown" (or "마크다운").

#### Client and React
- **Safe Markdown** written for this module (no HTML is ever rendered, no `dangerouslySetInnerHTML`): headings,
  emphasis, strikethrough, inline code, fenced code blocks (also while still streaming), tables, lists, quotes and
  links. Only `http(s)` and `mailto` links open, in a new tab with `noopener noreferrer`. Images are **blocked** and
  shown as a link-free placeholder unless the host passes `allowImage`.
- **Copy** buttons for an answer and for each code block, with "Copied" / "Copy failed" feedback.
- **Edit** a sent message and **Regenerate** an answer; both branch (see above). A banner links back to the original.
- **Conversation list** with search and rename (`conversationList` prop, `useConversations`, `ConversationList`).
- **Layouts:** `layout="inline" | "fullpage" | "sidebar"`, plus the floating `ChatWidget`, which fills the screen on
  phones (narrower than 480 px).
- **Themes:** `theme.mode` `light | dark | auto` and `theme.tokens`, applied as scoped `--thcb-*` CSS variables on
  `.thcb-root`; nothing leaks into the host page.
- **Replaceable parts:** `components={{ Markdown, CodeBlock, Sources, EmptyState }}` and `logo`.
- **Accessibility:** visible keyboard focus, `prefers-reduced-motion`, Korean IME-safe Enter in every editor, en/ko
  strings for everything new.
- `embed` (HTML script tag) accepts `theme`, `layout`, `conversationList`, `messageControls` and `allowImage`.

#### Behaviour changes callers can see
- The text of each message is now inside an element with `data-testid="chatbot-message-text"`. Tests that read a
  whole message bubble's text now also see the new button labels (Edit, Copy).
- `GET …/conversations` without `q` behaves as before (newest first, now at most 50 unless `limit` is given).

## [2.3.0] — 2026-12-08

### Conversation data lifecycle

Export, deletion, reliable file clean-up and opt-in retention. Details: [docs/DATA_LIFECYCLE.md](docs/DATA_LIFECYCLE.md).
This is a technical description, not a legal compliance certification.

#### Server
- **Migration `005_data_lifecycle.sql`:**
  - `conversation_deletions` (ledger: ids, times, reason, owner hash; no content);
  - `cleanup_jobs` (file clean-up outbox);
  - `retention_activations` and `retention_runs`;
  - indexes for retention and attachment links.
- **Export:** `GET …/conversations/:cid/export?format=json|markdown`.
  - Owner only; one consistent snapshot.
  - Safe file name, `no-store`, `nosniff`; `413 export_too_large` above 5,000 messages or 20 MiB.
  - Inaccessible citations lose their excerpts. Attachments are metadata only. Recorded actions are inert.
  - No tokens, keys, paths or extracted text.
- **Deletion:** `DELETE …/conversations/:cid`, owner only. One transaction that:
  - deletes messages, queue items, runs, the queue row, the conversation, and the attachments no other conversation
    links;
  - writes the ledger and the clean-up jobs.

  After it, running answers are aborted (also in other processes), late workers are fenced out, and streams get
  `conversation.deleted`. Repeats return `alreadyDeleted`. Others always get `404`. Knowledge documents are never
  deleted.
- **File clean-up worker:** leased, idempotent, exponential backoff. It records only error codes.
- **Retention per project** (`retention` in projects.json; explicit `enabled`):
  - age is measured from the last meaningful activity;
  - dry run, then **explicit activation** confirmed with the dry-run total; a changed policy stops deleting until it
    is re-activated;
  - bounded batches, a cross-process advisory lock, a bounded grace for running answers, run records;
  - a separate expiry for unlinked uploads;
  - schedule `CHATBOT_RETENTION_INTERVAL_MINUTES`.
- **CLI:** `chatbot-server retention plan|activate|run|deactivate`, `cleanup status|run`,
  `deletions export|reapply` (restore without resurrection).
- `conversations.updatedAt` is now the activity clock (submit, edit, answer start/finish; never reads).
- Submitting to a conversation deleted at the same moment returns `404`. CORS exposes `content-disposition`.
- **Development only:** `devLifecycleControls` (simulated clean-up failures, back-dating, retention controls) is
  refused unless `CHATBOT_ENV=development`.

#### Client and UI
- `ChatClient.exportConversation`, `exportConversationJson`, `deleteConversation`. `watch` stops on
  `conversation.deleted`.
- `useChat`: `exportConversation`, `deleteConversation`, `lifecycleBusy`. Deletion clears the view, stops the watch,
  ignores stale callbacks, and tells other tabs.
- `ChatPanel`: a **Conversation ▾** menu (Export JSON, Export Markdown, Delete conversation…) with a confirmation
  dialog, busy and disabled states, en/ko text, and `conversationControls` / `onExport` props, also in the embed.
  **New chat** keeps the old conversation; only Delete removes it.

#### Verification
- `packages/server/test/lifecycle.test.ts` covers memory and PostgreSQL (isolated database): export content and
  permissions, deletion and shared attachments, five race scenarios, clean-up retry, retention boundaries and
  activation, multi-process sweep and clean-up, and restore.
- React and client tests. Review page `#lifecycle` with its e2e test. External consumers (headless, React 18/19)
  export and delete from the installed tarballs.

## [2.2.0] — 2026-12-08

### Server-side message queue

Users can keep sending while an answer is generated. The server, not the browser tab, now owns the queue.

#### Server
- PostgreSQL tables `conversation_queues`, `queue_items`, `queue_runs` (migration `003_message_queue.sql`); memory
  mode has the same rules, marked non-durable.
- One running answer per conversation across tabs and processes: atomic claims (`SKIP LOCKED`), a partial unique
  index, leases with heartbeats and fenced writes. No transaction is held during the model call.
- Idempotent submissions (`clientSubmissionId`, fingerprinted; reused key with other content → `409`) and
  idempotent conversation creation (`clientRequestId`).
- Stop cancels the running answer (partial text kept as `cancelled`) and pauses; Resume is explicit. Failures pause
  with Retry (a new attempt linked to the previous run) and Skip. Edit and remove only while waiting, with versions.
- Restart: waiting items survive; an answer lost after the model call is `interrupted` and never regenerated
  automatically; one lost before the model call is requeued.
- Identity: each request stores an identity snapshot and a validity window (never a token). An expired window
  pauses with `auth_required`; starting work (submit, Resume, Retry, Skip) needs an unexpired token, with no clock
  tolerance. Evidence and attachments are re-checked when an item starts.
- `GET …/events`: snapshot + `run.*` events with token offsets; `auth_expired` when the token ends. Event streams
  end cleanly on server shutdown.
- `/chat` and `/chat/stream` go through the queue (`queued` event first; a disconnect no longer stops the answer;
  `409 conversation_paused`).
- Development-only fault injection for the mock provider (`faults`: `[slow]`, `[fail]`, `[fail-once]`, `[hold]`),
  refused in production.

#### Clients
- `ChatClient`: `submit` (retries network errors with the same key), `queue`, `watch` (reconnects, resynchronizes
  from snapshots), `editQueued`, `removeQueued`, `clearQueue`, `stopQueue`, `resumeQueue`, `retryQueued`,
  `skipQueued`, `applyToken`, `newId`. Network failures of JSON requests are reported as `code: "network"`.
- `useChat` / `ChatPanel` / `ChatWidget` / embed: server-driven state; queued list with position, edit and remove;
  pause banner with Resume; Retry and Skip; connection and notice lines; New chat cancels the old conversation's
  waiting messages on the server and says so if it could not. Late events of a previous conversation or account
  are ignored. English and Korean text.
- Reconnect checks with the server (`/me`) that the caller is accepted again; it sends nothing.

#### Installable packages and external consumers
- `npm run pack:check`: clean builds, `npm pack`, and an inspection of what is inside each tarball.
- `@triple-h/chatbot-server` has a command line, `chatbot-server start | migrate | seed | classify`, a package
  README and `projects.example.json`. Installed as a package, relative paths (`.env`, projects file, `file:` keys,
  attachments) resolve from the current directory or `CHATBOT_BASE_DIR`, never from inside `node_modules`. Inside
  this repository nothing changes.
- `npm run external:check`: fictional React 19, React 18, plain-HTML, headless and backend apps outside the
  repository install only the tarballs and pass browser and headless checks (`examples/consumers`, `e2e-external`).
- Embed: inherited host-page styles (font size, colour, letter-spacing, text-transform…) no longer leak into the
  Shadow DOM (`:host { all: initial }`). Found by the external HTML check.
- `ChatWidget` close button has `data-testid="chatbot-close"`. The mock provider offers a `ui_command` button for
  "run command NAME" (development and tests).
- Docs: `docs/QUICKSTART.md`, `docs/PUBLISHING.md`; the checklist now tracks the whole product backlog.

#### Independent product scope
- The module is built and verified on its own. Demo projects and adapter examples are now clearly FICTIONAL host
  applications (`example-workspace`, `example-docs`, `example-records`, `example-meetings`, …); no real
  application's routes or rules remain in shared code, fixtures or examples.
- Answers keep their sanitized actions (`Message.actions`, migration `004_message_actions.sql`), so reloads and other
  tabs show the same navigation and tool buttons; actions are re-sanitized when read.
- Opt-in tests: `npm run test:live` (real local models through Ollama: chat + embeddings, through the queue and the
  built-in knowledge) and `npm run test:examples` (the HTTP adapters against the example FastAPI service).
- `docs/CONSUMER_CONTRACT.md`: what an application must supply, and the two verification levels.

#### Review and docs
- `review.html#queue`: 12 automated scenarios and manual steps; project `review-queue` (fictional users).
- `examples/headless-queue.mjs`; PROTOCOL, ARCHITECTURE, SECURITY, MIGRATION (2.1 → 2.2), INTEGRATION updated.

## [2.1.0] — 2026-12-08

### Verified identity and permission-aware knowledge

The server fails closed until a project declares its auth. See [MIGRATION.md](MIGRATION.md#20---21-verified-identity-and-document-permissions).

#### Identity
- **JWT verification with `jose`:**
  - public key, JWKS file or remote JWKS (bounded cache, rotation without restart);
  - an allowlist of asymmetric algorithms;
  - `iss`, `aud`, `exp`, `nbf` and `sub` checks;
  - project membership taken from the token, not the URL.
- **Trusted host backend.** Project-scoped service keys, optional delegation (`x-chatbot-on-behalf-of`), refused
  from browsers.
- **Demo identity is development-only:**
  - it needs `CHATBOT_ENV=development` and `CHATBOT_ALLOW_DEMO_AUTH=true`, and `CHATBOT_ENV` defaults to
    `production`;
  - it is labelled in `/v1/health`, `ProjectInfo` and the chat panel.
- **Status codes.** 401 and 403 are now separate (with `WWW-Authenticate`). 404 is used for records you may not
  read.

#### Knowledge permissions
- **Visibility levels:** `private` (default), `restricted` (users/groups), `project` (publish role), and
  `unclassified` for legacy rows.
- **Source ids are unique per owner namespace,** so nobody can overwrite someone else's document.
- **Retrieval filters before ranking and top-k:** vector, keyword and RRF in PostgreSQL and memory alike.
  Citations and previews follow the same rule, and every open is re-checked.
- **New endpoints:** `GET /me`, `GET /documents`, `GET /documents/:id`, `PATCH /documents/:id/access` and
  `DELETE /documents/:id`.

#### History after revocation or deletion
- **Answers record their dependencies,** inherited through the history.
- **Answers whose sources are no longer readable are withheld** from future model input. Stored text stays;
  citations are marked `available: false`.

#### HTTP adapters
- **Signed assertion.** The server signs a short-lived assertion for each upstream (audience-bound); browser
  tokens are never forwarded.
- **Optional `accessCheckUrl`.**
- **Fail closed** (503 `knowledge_unavailable`) with no project-wide fallback.
- **The FastAPI example verifies assertions** with PyJWT.

#### Clients
- **`getToken` callback** for `ChatClient`, React (`ChatPanel`, `ChatWidget`, `useChat`) and the embed
  (`getToken`, `data-token-function`).
- **Reconnect state after 401.** Chat is never retried automatically, and the unsent text returns to the input.
- **Message queue:** type and send while an answer streams; messages are sent one at a time, in order, and can be
  removed.

#### Migration and tooling
- **Migration `002_identity_permissions`** keeps legacy conversations unreachable, classifies only the known
  fixtures, and fails closed for everything else. Operators classify the rest with `npm run db:classify`.
- **`npm run auth:dev-setup`** creates the fictional development keys explicitly; nothing is generated at
  startup.
- **Local review pages** (`/review.html`) use fictional users, the local dev IdP and a FAKE upstream.
- **`env:NAME` references** are now accepted for upstream URLs in project files.

## [2.0.0] — 2026-12-07

### Reusable, project-aware chatbot platform (breaking)

- **Workspace:** an npm workspace with `packages/chatbot` (the browser package, still `@triple-h/chatbot`),
  `packages/server` (the reference Fastify backend) and `apps/showcase` (a Vite demo). `dist/` is no longer committed.
- **Protocol v2:** project-scoped REST and SSE routes, conversations, citations, attachments and safe actions. See
  `docs/PROTOCOL.md`.
- **New exports:**
  - `@triple-h/chatbot/protocol` and `@triple-h/chatbot/client`, framework-independent;
  - `@triple-h/chatbot/react` (`ChatPanel`, `ChatWidget`, `useChat`);
  - `@triple-h/chatbot/embed.js`, a universal `<script>` embed inside a Shadow DOM.
- **Reference server:**
  - Providers: mock, Ollama, OpenAI-compatible, and HTTP adapters for existing backends (legacy-talk, json,
    sse-text, openai-stream).
  - Built-in RAG (pgvector + full-text, RRF) or the project's own search over HTTP.
  - PostgreSQL persistence with migrations; local-disk attachments.
  - Per-project origins, bearer auth and rate limits. Secrets are read from the environment on the server only.
- **Breaking:** the `script` action and its in-browser execution were removed. See `MIGRATION.md`.
- **Kept:** `ChatbotOverlay` and the 1.x types and clients. The reference server also answers `/chatbot/talk`,
  `/chatbot/talk/stream` and `/chatbot/version`.

## [1.1.0] — 2026-05-08

### Streaming + multi-agent routing + protocol adapters

Backwards-compatible. v1.0 configs continue to work unchanged — every new field
is optional. The chatbot only switches to the new code paths when you opt in
via `config.streaming` and/or `config.subAgents`.

**Streaming SSE (token-by-token rendering)**
- New `askStreaming()` engine function, exported from the package root
- Three wire protocols out of the box (`config.streaming.protocol`):
  - `"openai-stream"` (default) — OpenAI-compatible chat completions SSE.
    Reads `data: {"choices":[{"delta":{"content":"..."}}]}` lines.
    Stream ends with `data: [DONE]`.
  - `"sse"` — generic Server-Sent Events. Each `data:` line's payload is
    appended to the running reply as raw text.
  - `"json"` — fully custom. Caller supplies `streaming.tokenExtractor` to
    parse each line. Use for any non-standard wire format.
- Optional `streaming.bodyBuilder` for backends that expect a different request
  shape (OpenAI chat completions, OpenClaw Gateway, etc.)
- `<ChatbotOverlay>` automatically uses streaming when `config.streaming` is
  set; falls back to `ask()` otherwise. No prop changes required.
- Stream is abortable via `AbortSignal` for "Stop generating" UI.

**Multi-agent routing (orchestrator-style platforms)**
- New `SubAgent` type — declares one of N domain agents your orchestrator
  can route to (e.g. portfolio-orchestrator → lease, legal, equity, etc.)
- New `AgentConfig.subAgents?: SubAgent[]` registry, sent inline with every
  TALK request so the backend classifier has full context to route.
- New `AgentConfig.subAgentRouting?: "passthrough" | "auto" | "explicit"`
  - `"passthrough"` (default) — single backend, no routing
  - `"auto"` — backend LLM picks the sub-agent
  - `"explicit"` — caller sets `targetAgentId` per request (UI selector lands in v1.2)
- New `TalkRequest.targetAgentId?: string` — pre-resolved sub-agent target.

**New exports**
- `askStreaming` (engine function)
- `StreamProtocol`, `StreamingConfig`, `StreamingTalkCallbacks` (types)
- `SubAgent`, `SubAgentRouting` (types)

**No breaking changes.** `MODULE_VERSION = "1.1.0"`. Stable API contract unchanged.

---

## [1.0.0] — 2026-05-08

### First stable release — all 5 pillars complete

**🧠 TALK**
- Natural-language Q&A with Claude Haiku LLM classifier
- Two-tier routing: keyword/fuzzy fast path + LLM fallback
- Conversation history (last 6 turns + currentPath) for pronoun resolution
- Per-agent `knowledgeBase` (purpose, menus, features, FAQ) for UI/structure questions
- Bilingual EN/KO with auto language detection
- Per-agent intents + knowledge sent inline → backend has zero agent-specific code

**⚡ ACTION**
- Internal navigation + external URL navigation (with optional `highlight` for scroll-and-glow)
- Triggers (POST jobs to backend endpoints)
- Multi-step workflows with LLM planner + variable passing (`{{step1.reply}}`)
- UI commands (close/scroll/refresh/back/clear-chat etc.) with built-in handlers + per-agent overrides via `commands` prop
- LLM-generated JS scripts with mandatory user confirmation (safety filter blocks fetch/eval/cookie access)
- Confirmation gate for risky intents (`requires_confirmation: true`)

**👁 PERCEPTION**
- Voice input via MediaRecorder + server-side transcription (Whisper → Gemini fallback)
- Text input
- Image input via Gemini Vision (file picker, paste, drag-drop, camera capture)
- File upload: PDF (pypdf), Excel (openpyxl), CSV (csv module), DOCX (python-docx), text/markdown
- Sensor passthrough via `window.__chatbotPerceive(data, hint)` for any host code

**📢 PROACTIVE**
- WebSocket listener for server-pushed `chatbot.proactive` events
- Severity levels: info / warning / error / critical
- Per-agent filtering via optional `agentId`
- `POST /chatbot/proactive/emit` endpoint for any backend
- `window.__chatbotPush(notification)` for any frontend code
- First-load morning briefing (VIP example)
- Scheduler `alert()` integration — every job failure pushes to chatbots

**🔁 SELF-IMPROVE**
- Auto-vocabulary expansion: LLM-classified phrasings auto-add to intent examples
- Correction detection (EN + KO patterns) with persistent storage
- Auto-FAQ: 3+ identical successful queries → cached reply, skip LLM
- Length-preference detection (terse/normal/detailed) → constrains LLM word cap
- Topic affinity tracking
- `GET /chatbot/health` dashboard with accuracy %, fallback %, by-source split, top intents, top failing queries
- `GET /chatbot/skill-suggestions` cluster of repeat fallbacks → missing intents
- `_chatbot_self_improvement` cron every 6 hours

### Architecture

- **Frontend**: React 18 component (`<ChatbotOverlay>`) + framework-agnostic engine (`ask`, `transcribe`, `detectLanguage`)
- **Backend**: FastAPI service modules (`services/chatbot_*.py`) + 7 routes under `/chatbot/*`
- **DB**: 4 new tables (`chatbot_interactions`, `chatbot_corrections`, `chatbot_auto_examples`, `chatbot_user_profiles`)
- **Reusability**: agents pass their config inline with each request — backend has zero agent-specific code (default VIP fallback only for legacy)

### Verified via end-to-end tests

- 10+ natural-language variations (TALK)
- 7 action types including 2-step workflow with variable passing (ACTION)
- 6 file types via /chatbot/perceive (PERCEPTION)
- 4 severity levels via /chatbot/proactive/emit (PROACTIVE)
- Auto-vocab + auto-FAQ swap (SELF-IMPROVE)

---

## [0.1.0] — 2026-05-07 (pre-release)

Initial structure: TALK pillar built, ACTION partial, PERCEPTION basic, PROACTIVE/SELF-IMPROVE not yet implemented. Internal milestone — not for distribution.
