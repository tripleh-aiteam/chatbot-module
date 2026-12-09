# Implementation checklist — 2.5.0

Each requirement from the implementation brief, with the code that meets it and the evidence.

**Scope:** `chatbot-module` is an independent product. It is built and verified with fictional projects, users and
documents and with clearly labelled example services. No consuming application (Digital Twin, Law Agent, LRT, Meeting
Agent or any other) is connected; each one is a separate, future integration task. What a consumer must supply:
[CONSUMER_CONTRACT.md](CONSUMER_CONTRACT.md).

**Status key:** ✅ done and checked · ⚠️ done with a stated limit · ⏳ not done.

**Capability labels** (each claim names one; they are never merged):

| Label | Meaning |
|---|---|
| **[Adapter-tested]** | The adapter contract is tested against a fake or example service shipped in this repository (in-test gateways, FAKE upstream, example FastAPI service, dev IdP). No real external service was called. |
| **[Real-local-model-tested]** | A real model running locally (Ollama) was called by `npm run test:live`. |
| **[Real-cloud-provider-tested]** | A real hosted model provider was called. **No row has this label: no cloud provider has been called by this module's tests.** |
| **[External-consumer-tested]** | Installed from the packed tarballs into fictional apps outside the repository and checked there (`npm run external:check`). |
| **Not tested** | Implemented or documented, but no automated test exercises it. |

**[real app]**, verification against a real consuming application, is a separate future level. **No row has it.**

**Commands used as evidence:**
- `npm run verify`, which runs:
  - typecheck;
  - unit and integration tests;
  - the build;
  - e2e in memory mode;
  - with Docker running: database migrate and seed, the PostgreSQL integration tests, and e2e in PostgreSQL mode.
- `npm test`
- `npm run test:e2e`
- `npm run test:live` (opt-in, needs local Ollama) and `npm run test:examples` (opt-in, needs Python with fastapi,
  uvicorn and pyjwt).

## Architecture and packaging

| # | Requirement | Where | Evidence | |
|---|---|---|---|---|
| 1 | TypeScript, npm workspaces, keep `@triple-h/chatbot` | `package.json`, `packages/chatbot/package.json` | `npm run typecheck` (3 workspaces) | ✅ |
| 2 | Framework-independent protocol and client | `packages/chatbot/src/protocol`, `src/client` | `protocol.test.ts`, `client.test.ts`; e2e "the headless client streams without the React components" | ✅ |
| 3 | React components | `src/react/{useChat,ChatPanel,ChatWidget}` | `ChatPanel.test.tsx`; e2e conversation tests | ✅ |
| 4 | Universal browser embed | `src/embed/index.tsx`, `vite.embed.config.ts` → `dist/embed/chatbot-embed.js` | e2e "the universal embed works on a plain HTML page" | ✅ |
| 5 | Node/Fastify reference backend | `packages/server/src/app.ts`, `chat-service.ts` | `app.test.ts` | ✅ |
| 6 | Provider adapters | `packages/server/src/providers/*` | `units.test.ts` (mock); `http-adapters.test.ts` (legacy-talk, json, sse-text, openai-compatible) | ✅ mock, legacy-talk, json, sse-text, openai-compatible **[Adapter-tested]** (fake gateways); `ollama` **[Real-local-model-tested]** (row 62); cloud providers: **none tested** |
| 7 | RAG and storage adapters behind interfaces | `src/rag`, `src/storage`, `src/embeddings` | `units.test.ts` "finds the right document…"; `postgres.test.ts` "pgvector + full-text search…" | ⚠️ exact search, no ANN index yet |
| 8 | PostgreSQL + pgvector, migrations | `src/db/migrations/001_init.sql`, `src/db/migrator.ts`, `docker-compose.yml` | `postgres.test.ts` "migrations are idempotent" | ✅ |
| 9 | Local-disk attachments behind an interface | `src/attachments/index.ts` | `units.test.ts` "keeps files inside the storage root…"; `app.test.ts` attachment tests | ✅ |
| 10 | Vite showcase and examples | `apps/showcase`, `examples/` | e2e suite; `units.test.ts` "examples/projects.adapters.example.json is a valid projects file" | ✅ |

## Integration modes

| # | Requirement | Where | Evidence | |
|---|---|---|---|---|
| 11 | HTTP adapters for existing FastAPI backends | `providers/http-backend.ts`, `rag/index.ts` `HttpRetriever`, `examples/fastapi-adapter/main.py` | `http-adapters.test.ts` (fake upstream); `example-fastapi.test.ts` | ✅ [Adapter-tested]; no [real app] yet (future, per application) |
| 12 | Standard backend | the reference server with `builtin` RAG | `app.test.ts`, `postgres.test.ts` | ✅ |
| 13 | Headless client | `ChatClient`, `examples/headless-node.mjs` | `client.test.ts`; e2e headless test | ✅ |
| 14 | Project-aware: one server, many projects | `projects.json`, `projects.ts` | `app.test.ts` "continues a conversation… hides it from other users"; e2e "per-project knowledge…" | ✅ |
| 15 | 1.x compatibility | `src/index.ts` legacy exports; `/chatbot/talk`, `/chatbot/talk/stream`, `/chatbot/version` | `app.test.ts` 1.x tests; `MIGRATION.md` | ✅ |

## Security

| # | Requirement | Where | Evidence | |
|---|---|---|---|---|
| 16 | No server credentials in browser packages | `env:` references resolved in `config.ts`; `publicProjectInfo` | `units.test.ts` "public info never contains…", "resolves env: secrets on the server only" | ✅ |
| 17 | Remove generated-JS execution (major version) | `ChatbotOverlay.tsx`, `types.ts`, `sanitizeAction`; version 2.0.0 | `legacy-safety.test.ts`; `protocol.test.ts` "never accepts the removed 1.x script action" | ✅ |
| 18 | Safe actions only, user-triggered | `sanitizeAction`, `ChatPanel` action buttons | `app.test.ts` "drops unsafe provider actions…"; `client.test.ts` | ✅ |
| 19 | Origin policy, auth, rate limit | `app.ts` | `app.test.ts` CORS, bearer, rate-limit and user-id tests | ⚠️ the user header identifies but does not authenticate; the limiter is per process (see SECURITY.md) |
| 20 | Knowledge and attachments treated as data | `buildPrompt` | `units.test.ts` "puts knowledge and attachments in the system prompt as data…" | ⚠️ reduces prompt injection, does not prevent it |

## Development experience

| # | Requirement | Where | Evidence | |
|---|---|---|---|---|
| 21 | Scripts: dev, build, typecheck, test, test:e2e, verify | root `package.json`, `scripts/dev.mjs`, `scripts/verify.mjs` | `npm run verify` summary | ✅ |
| 22 | Showcase 4310, API 4311, loopback, free-port fallback, never kill unrelated processes | `scripts/dev.mjs` (`pickPort`, `stopAll` stops its own children only) | `npm run dev` prints the actual URLs; e2e uses 4320/4321 with strict ports | ✅ |
| 23 | `.env.example` without secrets; Docker Compose | `.env.example`, `docker-compose.yml` (DB bound to 127.0.0.1:5434) | review | ✅ |
| 24 | Migration and fixture commands, fictional fixtures | `npm run db:migrate`, `npm run db:seed`, `src/fixtures/demo-documents.ts` | `postgres.test.ts` "the seed command's loader is idempotent" | ✅ |
| 25 | Deterministic mock provider | `providers/mock.ts` | `units.test.ts` "is deterministic…" | ✅ |
| 26 | Real persistence; memory mode never presented as persistence | `storage/postgres.ts`; `persistence { mode, durable }`; UI badge; startup warning | `postgres.test.ts` "a streamed conversation survives a server restart"; `app.test.ts` "reports memory mode honestly"; e2e persistence test | ✅ |

## Acceptance

| # | Requirement | Evidence | |
|---|---|---|---|
| 27 | The workspace starts | `npm run dev`: showcase http://127.0.0.1:4310, API http://127.0.0.1:4311 | ✅ |
| 28 | The showcase calls the API | e2e "the showcase reaches the API and shows the persistence mode" | ✅ |
| 29 | A mock streamed conversation works | e2e "a mock-backed conversation streams token by token, cites sources, and survives a reload" (memory and PostgreSQL modes) | ✅ |

## 2.1.0: verified identity and permission-aware knowledge

All test files are under `packages/server/test` unless the path says otherwise.

| # | Requirement | Where | Evidence | |
|---|---|---|---|---|
| 30 | Verified principal (subject, tenant, membership, roles, groups) | `server/src/auth/{index,types}.ts` | `auth.test.ts` | ✅ |
| 31 | JWT: public key / JWKS, algorithm allowlist, iss/aud/exp/nbf, rotation, bounded cache | `Authenticator.fromJwt`, `keyFor` (jose) | `auth.test.ts`: missing, malformed, expired, tampered, wrong iss/aud/alg, unknown key, rotation, JWKS down → 503; review page `#auth` | ✅ |
| 32 | Trusted backend delegation, project-scoped, never from browsers | `Authenticator.fromService` | `auth.test.ts`: invalid delegation, origin refused, cross-project key; review `#auth` | ✅ |
| 33 | Demo identity only by explicit development config; refused in production; labelled | `assertAuthPolicy`, `config.ts`, `/v1/health`, `ChatPanel` badge | `auth.test.ts` "dev identity refused in production"; `app.test.ts` health auth | ✅ |
| 34 | No silent key generation | `scripts/auth-dev-setup.mjs` (explicit, refuses production) | review | ✅ |
| 35 | Identity on every route, including legacy; `x-chatbot-user` not authoritative | `app.ts` `withPrincipal` | `auth.test.ts` spoofed header; `app.test.ts` legacy tests | ✅ |
| 36 | Token callbacks for React, headless and embed; reconnect; no automatic repeat | `client/index.ts` `getToken`, `useChat`, `ChatPanel`, `embed/index.tsx` | `packages/chatbot/test/client-auth.test.ts`, `ChatPanel.test.tsx` (401 → reconnect, no duplicate POST) | ✅ |
| 37 | Visibility private / restricted / project, private by default, role-gated management | `auth/permissions.ts`, `rag/knowledge.ts` | `permissions.test.ts` (Alice/Bob, shared, restricted, admin); review `#documents` | ✅ |
| 38 | Same source id cannot overwrite another owner's document | namespace + `documents_source_identity` | `permissions.test.ts`; review `#documents` | ✅ |
| 39 | Filter before top-k for vector, keyword and RRF; citations and previews; re-check on open | `storage/postgres.ts` `readableSql`, `storage/memory.ts` | `permissions.test.ts` store parity (memory and PostgreSQL); recorded provider payloads | ✅ |
| 40 | History after revocation or deletion | `chat-service.ts` `modelHistory`, provenance | `history.test.ts`; review `#revocation` | ✅ |
| 41 | HTTP adapter delegation (signed assertion, fail closed) and a FastAPI example | `auth/assertion.ts`, `HttpRetriever`, `examples/fastapi-adapter/main.py` | `adapter-identity.test.ts` (FAKE upstream); review `#adapter`; `example-fastapi.test.ts` runs the example service against real server-signed assertions | ✅ [Adapter-tested]; no [real app] yet |
| 42 | Versioned migration, tested on existing records; classification path | `db/migrations/002_identity_permissions.sql`, `db/classify.ts` | `postgres.test.ts` migration 002 test | ✅ |
| 43 | Client message queue (type while an answer streams) | replaced in 2.2 by the server queue (44–58) | — | ✅ |

## 2.2.0: server-side message queue

Server tests are in `packages/server/test/queue.test.ts` and run against both stores (memory, and PostgreSQL when
`TEST_DATABASE_URL` is set), unless stated otherwise.

| # | Requirement | Where | Evidence | |
|---|---|---|---|---|
| 44 | Queue and run state in PostgreSQL, scoped by tenant, project, conversation, owner and submission id | `db/migrations/003_message_queue.sql`, `queue/postgres.ts` | `postgres.test.ts` migration 003 test; all queue tests on the PostgreSQL store | ✅ |
| 45 | Memory mode: same rules, clearly non-durable | `queue/memory.ts`, `QueueSnapshot.durable` | all queue tests on the memory store; panel badge | ✅ |
| 46 | Sequential answers, context of earlier answers, limit (default 10, configurable) | `QueueWorker`, `QueueService`, `projects.ts` `queue.maxPending` | "A → B → C"; "limit 429"; review `#queue` sequential | ✅ |
| 47 | At most one active run per conversation; atomic claims; safe across tabs and workers | `queue_runs_one_active`, `claim` (`SKIP LOCKED`) | "two tabs"; "two workers"; "racing claims"; review two-tab check; e2e queue UI | ✅ |
| 48 | Lease + fencing; no transaction held during the model call; no blind regeneration | `heartbeat`, `fenced()`, `markProviderStarted` | "lease expired after the model call" (fenced writes refused, no reclaim); "lease expired before the model call" (requeued) | ✅ |
| 49 | Idempotent submission (key, fingerprint, simultaneous duplicates, conflict, retry is a new attempt) | `QueueService.submit`, unique key index | "duplicate submissions" (5 at once → one 201); conflict 409; retry `attempts + 1`, `previous_run_id`; review `q-idempotent` | ✅ |
| 50 | Stop: cancel, keep partial as cancelled, pause, explicit Resume | `stop`, `applyFinish` | "Stop/Resume"; race "Stop vs completion"; `ChatPanel.test.tsx`; e2e Stop; review `q-stop-resume` | ✅ |
| 51 | Failure: shown, pauses, Retry / Skip / Resume | `finish(failed)`, `retry`, `skip` | "failure with Retry", "Skip"; `ChatPanel.test.tsx`; e2e failure; review `q-failure-*` | ✅ |
| 52 | Edit / remove only while pending, optimistic versions; attachment ownership | `edit`, `remove`, `checkAttachments` | "edit and remove (stale, not_pending)"; race "remove vs claim"; review `q-edit-remove` | ✅ |
| 53 | New conversation cancels the old one's pending items (with an explanation on failure) | `useChat.reset` → `clearQueue(old, upTo)` | `ChatPanel.test.tsx` "New chat cancels…" and "if New chat cannot cancel…" (notice); race "clear vs submission"; review `q-new-conversation` | ✅ |
| 54 | Refresh / reconnect / restart: snapshots, offsets, no duplicate text or generation | `events` route, `watch`, `applyToken`, `recoverExpired`, `shutdown` | "refresh"; "SSE reconnect without duplication"; "graceful shutdown + restart"; "PostgreSQL restart"; e2e reload; `client-auth.test.ts` `applyToken` | ✅ |
| 55 | Authorization of every operation; re-check at start; no tokens or prompts stored | `routes.ts`, `stillAuthorized`, retrieval at start | intruders get 404 on 10 operations; "revocation while waiting"; "no token, marker, CONTEXT or Bearer in queue records"; review `q-isolation`, `q-permission-change` | ✅ |
| 56 | Expired auth pauses; Resume only with valid auth + explicit action; no automatic repeat | auth window, `requireLiveSession` | "expired auth pauses"; "inside clock tolerance cannot start work"; review `q-auth-expiry` | ✅ |
| 57 | Clients: same contract in client, useChat, panel, widget, embed; stale callbacks ignored; en/ko; accessibility | `client/index.ts`, `useChat.ts`, `ChatPanel.tsx` | `ChatPanel.test.tsx` against the real server (9 tests incl. account switch) | ✅ |
| 58 | Headless API documented with a working example | `examples/headless-queue.mjs`, INTEGRATION.md | run against the local API (see the PR) | ✅ |

## 2.2.0: independent-product scope

| # | Requirement | Where | Evidence | Status |
|---|---|---|---|---|
| 59 | No consuming application's routes, identity, schema or business rules in shared code; fictional demo projects | `projects.json` (`example-workspace`, `example-docs`, `example-records`, `example-meetings`), `fixtures/demo-documents.ts`, `examples/projects.adapters.example.json` | `units.test.ts`; e2e project switch; `grep` for application names in `packages/` (only a migration-002 test fixture keeps old ids) | ✅ |
| 60 | Consumer contract documented (registration, identity, knowledge, provider, storage, actions, pages) | `docs/CONSUMER_CONTRACT.md`, SECURITY.md §4 | review of the document | ✅ |
| 61 | Generic HTTP search + answer adapters against a labelled example service, with per-user permissions | `examples/fastapi-adapter/main.py` | `npm run test:examples` (3 tests: answers as the verified user; Alice/Bob/other tenant see different documents; 401 without an assertion) | ✅ [Adapter-tested] |
| 62 | Real local LLM and embedding models inside the module | `providers/ollama.ts`, `embeddings` `OllamaEmbedder` | `npm run test:live` (embedding ordering; two queued questions answered in order with citations from the built-in store) with `gemma3:4b` and `qwen3.5` + `bge-m3` | ✅ [Real-local-model-tested] |
| 63 | Answer actions (navigation, tools) are stored with the answer and survive reload; run only on click | `db/migrations/004_message_actions.sql`, `Message.actions`, `visibleMessages` re-sanitizes | `app.test.ts` "actions in history (2.2)"; `ChatPanel.test.tsx` "actions run only on click…" (`onAction`, `commands`, unknown command ignored) | ✅ |
| 64 | Reuse shown through React, non-React embed and headless examples | `apps/showcase`, `examples/embed.html`, `examples/headless-*.mjs` | e2e suite; headless example runs | ✅ |


## 2.2.0: installable packages and external consumers

| # | Requirement | Where | Evidence | Status |
|---|---|---|---|---|
| 65 | Tarballs from `npm pack`; contents inspected (export targets and declarations exist; no tests, keys, env files, logs, data, source maps; no workspace paths; only declared imports; browser package free of server code and Node built-ins; React only a peer) | `scripts/pack-check.mjs`, both `package.json` files (`files`, `exports`, `bin`, `engines`, clean builds) | `npm run pack:check` | ✅ |
| 66 | Reference backend installable and runnable outside the repository | `packages/server/src/cli.ts` (`chatbot-server start/migrate/seed/classify`), `config.ts` (paths from the current directory or `CHATBOT_BASE_DIR`), `projects.example.json`, package README | `npm run external:check`: installed backend migrates an isolated database and serves in `CHATBOT_ENV=production` | ✅ [External-consumer-tested] |
| 67 | External React app (React 19 and React 18) installs only the tarball; panel + widget, custom theme, authenticated streaming, citations, Stop/Resume, queue order, reload, registered actions | `examples/consumers/react-app`, `e2e-external/external.spec.ts` | `npm run external:check` (TypeScript strict with `skipLibCheck: false`; exactly one React copy) | ✅ [External-consumer-tested] |
| 68 | External plain HTML page loads the distributed embed; token callback; open/close; registered actions; unmount; hostile host CSS does not break the widget | `examples/consumers/html-app`, embed `:host{all:initial}` reset | `npm run external:check` | ✅ [External-consumer-tested] |
| 69 | External headless Node client: sign-in, submit, live events, queue states, Stop/Resume, remove, idempotency, 401/403 errors; types resolve under NodeNext | `examples/consumers/headless` | `npm run external:check` (23 checks; export and delete added in 2.3) | ✅ [External-consumer-tested] |
| 70 | Accurate quickstart (backend, identity, React, HTML, headless, troubleshooting) | `docs/QUICKSTART.md`, package READMEs | followed by `external:check` | ✅ |
| 71 | Registry publication | `docs/PUBLISHING.md` (licence, registry, scope ownership, process) | — | ⏳ separate owner decision; packages stay `private` |
| 72 | Tested environments beyond Node 24 / Chrome / Windows | — | — | ⏳ Node 20, Firefox, Safari, Linux/macOS not tested yet |

## 2.3.0: conversation data lifecycle

Semantics: [DATA_LIFECYCLE.md](DATA_LIFECYCLE.md). Server tests run in memory **and** PostgreSQL mode (isolated
database `chatbot_lifecycle_test`, fictional data).

| # | Requirement | Where | Evidence | Status |
|---|---|---|---|---|
| 73 | Data inventory: conversation-owned, shared, independently retained | DATA_LIFECYCLE §1 | review of the document against the migrations | ✅ |
| 74 | Authenticated export, JSON (complete) and Markdown (transcript): metadata, statuses, timestamps, citations, attachment metadata, inert recorded actions, unanswered submissions | `lifecycle/export.ts`, `lifecycle/routes.ts`, protocol `ConversationExport` | `lifecycle.test.ts` "exports JSON and Markdown…", "exports unanswered submissions…" | ✅ |
| 75 | No tokens, keys, storage paths, extracted file text or inaccessible excerpts; visible-history policy kept; export ≠ model input | `buildExport`, `visibleMessages`, `EXPORT_NOTICES` | same tests (forbidden strings; `available: false` without snippet) | ✅ |
| 76 | Safe file names, download headers, bounded size | `exportFilename`, routes (`content-disposition`, `no-store`, `nosniff`), `413 export_too_large` | same tests; `client.test.ts` ignores unsafe `content-disposition` names | ✅ |
| 77 | Owner-only delete; other users and tenants get the same `404` before and after | `LifecycleService.delete` | "deletes messages…" (Bob); "development-only lifecycle controls…" (other tenant, identical body before and after) | ✅ |
| 78 | Immediately unavailable; queued items never start; running answer stopped; late workers cannot restore | `lifecycle/postgres.ts` `purge`, `QueueWorker.abortConversation`, fenced queue writes | "deleting a conversation with queued messages…", "a late worker cannot write after deletion" | ✅ |
| 79 | Conversation-owned attachments deleted; shared ones and knowledge kept; ownership from stored links only | `unusedElsewhere`, `FOR KEY SHARE` while linking | "deletes messages… keeps shared attachments, unlinked uploads and knowledge"; "delete racing attachment linking" | ✅ |
| 80 | Transaction-backed outbox for files; idempotent retries with backoff; failures record only an error code | `cleanup_jobs`, `CleanupWorker` | "file clean-up survives failures" (the DB row is checked for text and paths) | ✅ |
| 81 | Races: delete vs completion, claim, attachment linking, reconnect/export; concurrent deletes | — | the race tests in `lifecycle.test.ts` (both modes) | ✅ |
| 82 | Retention per project, explicit `enabled`; age from last meaningful activity (reads, polls, exports do not extend it) | `validateRetention`; activity bumps in both queue stores | "retention: dry run is exact at the boundary…"; "activity: submitting is activity…" | ✅ |
| 83 | Same deletion path; bounded active-run grace; bounded batches; dry run; observable runs | `RetentionService.sweep`, `retention_runs` | "…answering conversation is deferred…"; "…sweeps are bounded batches" | ✅ |
| 84 | Policy changes never delete silently: activation confirmed with the dry-run total | `retention_activations` (policy hash), `--confirm` | `count_mismatch` and `policy_changed` assertions | ✅ |
| 85 | Multi-process coordination for retention and clean-up | advisory lock; `SKIP LOCKED` leases | "two server processes sweep and clean up concurrently" (PostgreSQL) | ✅ |
| 86 | Unlinked-upload expiry, separate from conversations | `expireUnattachedUploads` | "retention: unlinked uploads expire separately" | ✅ |
| 87 | Deletion ledger without content; restore that prevents resurrection | `conversation_deletions`, `deletions export/reapply` | "restore: conversations brought back by an older backup are deleted again" (PostgreSQL); "reapplying the ledger is idempotent" | ⚠️ tested at the database level; not with a real `pg_dump` backup |
| 88 | Documented schedule and operator commands | `RetentionScheduler`, `readLifecycleEnv`, `lifecycle/cli.ts` | "lifecycle schedule from the environment"; the CLI itself is **Not tested** by an automated test | ⚠️ |
| 89 | Client and UI: Export JSON/Markdown, Delete with confirmation, en/ko, busy/disabled states, other tabs cleared, no reconnect, New chat distinct | `ChatClient`, `useChat`, `ChatPanel`, embed options | `ChatPanel.test.tsx`, `client.test.ts`, e2e "lifecycle UI", external React 18/19 and headless | ✅ [External-consumer-tested] |
| 90 | Local review `#lifecycle`: export, delete with queue, delete during generation, clean-up failure and recovery, retention dry run and apply; dev controls refused in production | `apps/showcase/src/review.tsx`, `review-lifecycle`, `devLifecycleControls` | e2e "every lifecycle check passes"; production refusal test | ✅ |
| 91 | Logs, backups and provider retention documented as outside deletion; no legal-certification claim | DATA_LIFECYCLE §6, §10 | review of the document | ✅ |

## 2.4.0: chat UI (Stage A of [NEXT_STAGE_PLAN.md](NEXT_STAGE_PLAN.md))

| # | Requirement | Where | Evidence | Status |
|---|---|---|---|---|
| 92 | Safe Markdown: tables, code blocks (also unfinished while streaming), lists, quotes; no HTML rendered; only http(s)/mailto links; images blocked unless `allowImage` | `react/markdown.tsx` | `markdown.test.tsx` (8 tests: script/`on*` text stays inert, `javascript:` links dropped, image placeholder); `ChatPanel.test.tsx` "renders answers as safe Markdown…" | ✅ |
| 93 | Copy answer and copy code with feedback | `react/clipboard.ts`, `CopyButton` | `ChatPanel.test.tsx` "copy says whether it worked…"; e2e "messages UI" | ✅ |
| 94 | Edit a sent message without rewriting history; regenerate as a branch | `conversations/routes.ts`, `branchConversation` (memory and PostgreSQL), `useChat.editMessage/regenerate` | `conversations.test.ts` (20 tests, both modes: copies, idempotency, other user 404, streaming → interrupted); `ChatPanel.test.tsx`; e2e "messages UI" | ✅ |
| 95 | Waiting messages of the original: explicit keep or cancel, never silent | `source_has_pending` | same tests; review check `msg-pending-decision` | ✅ |
| 96 | Conversation list, search, rename | `ConversationList.tsx`, `GET ?q=`, `PATCH` | `conversations.test.ts` (search escapes `%`/`_`, rename limits); review check `msg-list-search-rename` | ✅ |
| 97 | Inline, full page, sidebar and floating layouts; phone full screen | `ChatPanel` `layout`, `ChatWidget`, `SCOPED_CSS` | e2e "layouts: widget full screen on phone"; review `#layouts` | ✅ |
| 98 | Light/dark/auto themes with scoped tokens; replaceable components; logo | `react/theme.ts`, `components` prop | `ChatPanel.test.tsx` "themes and layouts…", "the host can replace…"; review `#layouts` (dark Korean demo) | ✅ |
| 99 | Keyboard focus, reduced motion, Korean IME, en/ko | `SCOPED_CSS`, `isComposing` checks, `strings.ts` | `ChatPanel.test.tsx` "…Enter during IME composition does not send"; review check `lay-a11y-css` | ⚠️ no screen-reader or automated contrast audit |
| 100 | Local review `#messages` and `#layouts` | `apps/showcase/src/review.tsx`, project `review-messages` | e2e `review.spec.ts` | ✅ |

## 2.5.0: knowledge evidence and evaluation (Stage B)

Semantics: [RAG.md](RAG.md). Server tests run in memory **and** PostgreSQL mode (isolated database `chatbot_rag_test`).

| # | Requirement | Where | Evidence | Status |
|---|---|---|---|---|
| 101 | Full evidence for the model, separate from people's previews | `toEvidence`, `evidenceBlock`, `Evidence` | `rag-evidence.test.ts` "the model gets the FULL passage…" (both modes) | ✅ [Adapter-tested] |
| 102 | Model-aware token budget: evidence, attachments, history; marked cuts; citations = what was sent | `context-budget.ts`, `ChatService.prepare` | "context budget" tests; "a small context window drops…" | ⚠️ token counts are estimates (no tokenizer per model) |
| 103 | Citation-number validation | `protocol/citations.ts`, ChatPanel marks, server log | "citation check" tests; `ChatPanel.test.tsx` "ChatPanel citations"; review `rag-unknown` | ✅ |
| 104 | Source locations (section, page) and effective dates | `chunkDocument`, migration 007, `Citation.location` | "passages know where they are"; review `rag-location`; eval location metric | ✅ |
| 105 | Follow-up retrieval | `rag/query.ts` `retrievalQuery` | "a follow-up is searched together…"; eval follow-up hits 2/2 on vs 0/2 off | ✅ |
| 106 | Missing and conflicting evidence behaviour | `RULES`, `NOTHING_FOUND` | "when nothing is found the model is told so…" | ⚠️ instructions only; how well a model follows them is measured by `eval:rag --answers` (RAG.md §7) |
| 107 | Current-version handling | `effectiveAt`, prompt rule | conflict questions in the evaluation set | ⚠️ relies on the ingester stating dates |
| 108 | Safe reindexing with per-record failure isolation | `KnowledgeService.reindex`, `chatbot-server reindex` | "reindexing" tests (both modes, incl. pre-2.5 documents); CLI run against the dev database | ✅ |
| 109 | Evaluation set: dev and held-out, en/ko, answerable, unanswerable, permission, conflict, follow-up; separate retrieval and answer metrics | `eval/rag`, `npm run eval:rag` | `rag-eval.test.ts` (mock); bge-m3 and snowflake-arctic-embed2 runs **[Real-local-model-tested]** | ✅ |
| 110 | Local review `#rag` | `review.tsx`, project `review-rag` | e2e `review.spec.ts` | ✅ |

## 2.6.0: reading files (Stage C)

Semantics: [FILES.md](FILES.md).

| # | Requirement | Where | Evidence | Status |
|---|---|---|---|---|
| 111 | PDF text by page, off the server thread, with deadline and heap limit | `attachments/pdf.ts` (unpdf in a worker) | `files.test.ts` "PDF reader"; real-tool PDF (Chrome, en/ko) | ✅ |
| 112 | DOCX (headings, tables), XLSX (sheets, dates), PPTX (slides) | `attachments/office.ts`, `attachments/zip.ts` | `files.test.ts` "Office readers"; python-docx and openpyxl files | ✅ |
| 113 | ZIP bomb, encryption and entity-expansion safety | `zip.ts` limits, `decodeXml` | "refuses ZIP bombs…"; "an entity declaration … is not expanded" | ✅ |
| 114 | Content check against the claimed type | `contentMismatch`, upload route | "content check"; API "a file whose bytes do not match…"; review `files-mismatch` | ✅ |
| 115 | Reading status, reasons and truncation, shown to people and the model | `readAttachment`, `AttachmentRef.reading`, migration 008, chips | `files.test.ts` "readAttachment"; `strings.test.ts`; e2e "files UI" | ✅ |
| 116 | Page and section locations for knowledge made from files | `POST …/documents { attachmentId }`, form feeds → `chunkDocument` | API "knowledge from an uploaded PDF keeps page locations"; review `files-pdf`, `files-office` | ✅ |
| 117 | OCR hook, off by default, with a declared location | `attachments/ocr.ts`, `attachments.ocr` | fake local OCR server in `files.test.ts`; review `files-ocr` (FAKE upstream) | ⚠️ [Adapter-tested] only; no real OCR engine tested |
| 118 | Local review `#files` | `review.tsx`, project `review-files` | e2e `review.spec.ts` | ✅ |

## 2.7.0: models, fallback and budgets (Stage D)

Semantics: [PROVIDERS.md](PROVIDERS.md).

| # | Requirement | Where | Evidence | Status |
|---|---|---|---|---|
| 119 | Fallback chain, only before the first text; never splices two models | `providers/chain.ts` | `providers.test.ts` "falls back…", "never splices…"; review `prov-fallback` (real connection failure) | ✅ |
| 120 | Retries opt-in (default 0), retryable errors only | `ProviderChain`, `providerPolicy.retries` | "retries the same provider only when the project asks…" | ✅ |
| 121 | Cooldown and recovery; a lone provider is always tried | `ProviderChain` health | "cools a failing provider down…", "a lone provider that is cooling down…" | ✅ |
| 122 | First-token and idle deadlines | `withDeadlines` | "gives up on a provider that sends nothing…", "ends an answer that stops arriving…" | ✅ |
| 123 | Context-window eligibility | `contextWindow` | "skips a provider whose context window is too small…" | ✅ |
| 124 | Local data never sent to a remote fallback by default; `localOnly` | `location`, `remoteFallbackWithContext`, `validateProviderPolicy` | "does not send retrieved knowledge or attachments…", "localOnly refuses…"; review `prov-no-context-to-cloud` (the FAKE cloud's received prompts are checked) | ✅ |
| 125 | Native Anthropic adapter | `providers/anthropic.ts` | fake server: request shape, headers, stream, cut-off, errors | ⚠️ [Adapter-tested] only; **no real Anthropic call** (no key or spending approval) |
| 126 | Native Gemini adapter | `providers/gemini.ts` | fake server: request shape, key in header (not URL), stream, cut-off, errors | ⚠️ [Adapter-tested] only; **no real Gemini call** |
| 127 | Ollama as a fallback behind a failed main model | `createProviderChain` | `npm run test:live` "live fallback to a real local model": gemma3:4b answered behind a main model that refused connections **[Real-local-model-tested]** | ✅ |
| 128 | Daily token budgets per user and project; `429 budget_exceeded` before the model is called | `ChatService.budgetRefusal`, `turnError` | "counts each user's tokens…" (memory and PostgreSQL); review `prov-budget` | ✅ |
| 129 | Usage counting (provider numbers or estimates), own numbers only | `usage_daily`, migration 009, `GET …/me/usage`, `myUsage()` | "usage totals add up…", "estimates tokens…", `client.test.ts`; review `prov-usage` | ✅ |
| 130 | Which model answered, stored and shown | `Message.answeredBy`, `messages.answered_by`, panel note | API "a fallback answers… records who answered"; `ChatPanel.test.tsx`; e2e "providers UI" | ✅ |
| 131 | Local review `#providers` | `review.tsx`, projects `review-providers`, `review-budget` | e2e `review.spec.ts` | ✅ |
| 132 | Application registry: pages and tools, checked at load | `app-registry.ts` `validateApp`, `projects.ts` | `actions.test.ts` "refuses unsafe or ambiguous declarations…"; `units.test.ts` review projects | ✅ |
| 133 | Exact parameter checks; unknown parameters refused | `checkParams` | "checks parameters exactly…"; review `act-confirm-exact` | ✅ |
| 134 | The model is told and offered only this user's pages and tools | `toolSpecs`, `appPromptBlock`, `authorizeAction`, `ChatService.offer` | "offers only what this user may use…", "tells the model only…", API "offers proposals only…", "the model is told only…"; review `act-by-role`, `act-offer-allowed-only` | ✅ |
| 135 | Tool calling in adapters | `openai-compatible.ts`, `ollama.ts`, `mock.ts`; `anthropic.ts`, `gemini.ts` since 2.8.1 (row 140) | fake servers; `npm run test:live` "live tool calling" with qwen3.5 **[Real-local-model-tested]** | ✅ |
| 136 | Every click re-checked with current roles, owner only | `POST …/actions/:index/check`, panel `clickAction` | "a click is re-checked with the user's CURRENT roles…"; `ChatPanel.test.tsx`; review `act-other-user` | ✅ |
| 137 | Confirmation with exact values before a server tool | panel dialog, `409 confirmation_required` | "a server tool runs only after confirmation…"; `ChatPanel.test.tsx`; e2e "actions UI" | ✅ |
| 138 | Server tool runs once, as the user, with a signed assertion and an idempotency key; honest failures | `tool-runner.ts`, `action_runs` (migration 010) | "…exactly once, as the clicking user", "a failed or timed-out tool is reported honestly and never repeated", "deleting the conversation deletes its tool runs"; review `act-run-once`, `act-app-own-rule` | ✅ against the FAKE application only; **no real application connected** |
| 139 | Local review `#actions` | `review.tsx`, project `review-actions`, fake upstream `/tools` | e2e `review.spec.ts` | ✅ |
| 140 | Tool calling in the native Anthropic and Gemini adapters, with argument checks (2.8.1) | `anthropicTools` (`input_schema`, streamed `input_json_delta`), `geminiTools` (`functionDeclarations`, `functionCall`), `argsObject` | `providers.test.ts` "anthropic: tools…", "gemini: tools…", malformed arguments dropped | ⚠️ [Adapter-tested] with fake servers only; **no real Anthropic or Gemini call** |
| 141 | A model without tool calling is marked and told so | `ProviderCommon.tools: false`, `toolCalling()` = all/some/none, `GET …/app` `toolCalling`, prompt sentence | "a model that cannot call tools gets none…"; "toolCalling all/some/none" | ✅ |
| 142 | The whole request is budgeted: instructions, application block, tool schemas, history, evidence, answer allowance (2.8.1) | `planContext({ tools })`, `estimateToolTokens`, chain context-window check per entry | "the budget includes tools", "chain withholds tools and counts them" | ✅ |
| 143 | Export includes tool proposals and outcomes as inert records; an unfinished run is "unknown" (2.8.1) | `ExportData.actionRuns`, `outcomeOf`, Markdown "outcome unknown" | `actions.test.ts` export outcome test (memory and PostgreSQL) | ✅ |
| 144 | Voice is opt-in per project and per host; capabilities published without addresses or keys (2.9) | `voice` config, `validateVoice`, `publicVoiceInfo`, `features.voice`, `ChatPanel voice`, embed `voice` / `data-voice` | `voice.test.ts` "tells clients no service address…", "is not offered when…"; `VoicePanel.test.tsx` "is shown only when…"; external check (mic absent in React app, present in the HTML embed) | ✅ |
| 145 | Transcription route: verified identity first, audio checked from its bytes, limits, deadline, cancel, usage | `voice/routes.ts`, `voice/audio.ts`, migration 011 | `voice.test.ts` (memory and PostgreSQL): fixtures, mismatch, malformed, oversized, too long/short, busy, rate, ceiling, budget, timeout, cancel over HTTP, 401, CORS preflight | ✅ [mock service] |
| 146 | Pluggable transcription: mock, Whisper-compatible HTTP (local or permitted remote); local-only never goes remote | `voice/transcribers.ts`, `voice/config.ts` | FAKE whisper server: multipart fields, key only server-side, error mapping, one request; config refusals | ⚠️ whisper-http [Adapter-tested] only; **no real recognition run** (no service or model here) |
| 147 | Browser recording: negotiated type, permission from a click, limits, one at a time, release on stop/cancel/pagehide/unmount | `voice/capture.ts` | `voice.test.ts` (simulated device); e2e `voice.spec.ts` with Chrome's simulated capture device | ✅ [simulated device]; **no real microphone** |
| 148 | Review/edit before Send; never auto-sent; Send goes through the normal queue | `react/voice.tsx`, `ChatPanel` | `VoicePanel.test.tsx`; e2e "the transcript waits in the box", "stays editable, and Send queues it" | ✅ |
| 149 | Late results dropped on cancel, account/project/conversation switch, unmount; 401 keeps the text | `useVoice` session key and generation | `VoicePanel.test.tsx` "late result…", "unmounting…", "expired sign-in…" | ✅ |
| 150 | Read aloud / Stop speaking, optional auto-read (off by default), speech text without formatting noise | `voice/speech.ts`, `ReadAloudButton`, `prepareSpeechText` | `voice.test.ts` (simulated speech), `VoicePanel.test.tsx`, e2e with a speech STUB | ✅ [stub]; no audible voice checked |
| 151 | Privacy: audio in memory only, not logged, not kept; transcripts not logged | route design, log fields | `voice.test.ts` "logs record the outcome…", "holds nothing afterwards"; review `voice-cancel-cleanup` | ✅ |
| 152 | Real-format en/ko fixtures and a documented scoring rubric | `apps/showcase/public/review-fixtures/`, `live-whisper.test.ts`, VOICE.md | rubric unit test; live test skipped (no `LIVE_WHISPER_URL`) | ⚠️ rubric ready; **not run against real recognition** |
| 153 | Local review `#voice` | `review.tsx`, project `review-voice` | e2e `review.spec.ts` (13 checks) and `voice.spec.ts` | ✅ |

## Product backlog against the original requirements

Status: **verified** (checked by tests or the external check) · **partial** (works with a stated gap) · **missing** ·
**optional** (not required for the product).

| Area | Status | What exists | What is missing |
|---|---|---|---|
| Installability and onboarding | partial | Tarballs, `chatbot-server` CLI, QUICKSTART, external React/HTML/headless check (rows 65–70) | Registry publication (decision), container image, more tested platforms |
| Flexible layouts, theme and component customization | verified | Inline, full page, sidebar, floating (phone full screen); light/dark/auto tokens as scoped CSS variables; replaceable Markdown, CodeBlock, Sources, EmptyState; logo (rows 97–98) | Screen-reader audit |
| Markdown, code blocks, copy, edit, retry | verified | Safe Markdown and code blocks, copy, edit a sent message and regenerate as branches, conversation list with search and rename (rows 92–96) | — |
| Local and cloud providers | partial | `ollama` **[Real-local-model-tested]**; `openai-compatible`, `http`, native `anthropic` and `gemini` **[Adapter-tested]** with fake servers (2.7); `mock` | **No cloud provider has been called** (no [Real-cloud-provider-tested] row): needs keys and spending approval |
| Eligible fallback, cooldown, retries, deadlines, budgets | verified | Fallback chain with context-window and local-data eligibility, opt-in retries, cooldown, first-token and idle deadlines, daily token budgets per user/project, usage counting (rows 119–131) | Cost (money) budgets; cooldown shared across processes |
| RAG evidence, token budgeting, citations, evaluation | verified | Full evidence with locations and dates, token budget, citation check, follow-up retrieval, reindex, evaluation set with real local embedders (rows 101–110) | Tokenizer per model, re-ranking, a larger evaluation set |
| PDF / Office extraction and images | partial | PDF, DOCX, XLSX, PPTX read with pages and sections; OCR hook (rows 111–118) | Image understanding (vision models), a real OCR engine, antivirus hook |
| Voice, transcription, speech | partial | Record → transcribe → review → Send; mock and Whisper-compatible services; read-aloud with browser voices; en/ko (rows 144–153) | Real recognition and a real microphone not yet checked; Firefox/Safari recording untested; no self-hosted speech voice |
| Menu registry, navigation, authorized tools | verified (fake application) | Menu registry, role-filtered tools, re-check on click, confirmation, server tools run once (rows 132–143) | A real application connected (future, per application) |
| Conversation export, deletion, retention | verified | Export JSON/Markdown, owner deletion, file clean-up outbox, opt-in retention with activation, deletion ledger (rows 73–91) | Export or delete **all** of one user's data in one request; admin deletion; secure erase |
| Multi-server operation | partial | Queue claims, leases and fencing are safe across processes (PostgreSQL) | Shared rate limiter and JWKS cache, live tokens across processes (tabs elsewhere see text each ~1.5 s) |
| Monitoring, backup, restoration | partial | `/v1/health`, structured logs, durable PostgreSQL storage, retention run records, deletion-ledger re-apply after a restore | Metrics, alerts, a tested end-to-end backup and restore (`pg_dump` + files) |
| Search at scale (ANN / HNSW) | optional until measured | Exact search | Add only with collection-size and latency evidence |
| GraphRAG, autonomous agents | optional | — | Not required |

## Next stage, inside chatbot-module (prioritized)

**P1**
1. ~~**Answer presentation:** safe Markdown and code blocks, copy, edit and resend a sent message.~~ Done in 2.4.0.
2. **Multiple instances:** a shared rate limiter and JWKS cache, live tokens across processes.
3. **Backup and restore** end to end (`pg_dump` + attachment files + ledger re-apply); basic metrics.
4. **User-level data requests:** export or delete all of one user's conversations at once; admin deletion.

**P2**
5. **Attachments:** ~~PDF and Office text extraction~~ (done in 2.6.0); images for vision-capable models, antivirus hook.
6. ~~**Provider fallback** with eligibility and cooldown, and token budgets.~~ Done in 2.7.0 (cost budgets remain).
7. ~~**RAG quality:** context token budget, retrieval evaluation set.~~ Done in 2.5.0.
8. **Operations:** admin API/UI for paused conversations; container image for the server.

**P3**
9. ~~**Voice** in v2.~~ Done in 2.9.0 (real recognition and microphone checks remain).
10. **Dev runner:** `npm run dev` does not notice when the API crashes under `tsx watch`.

Known limits that stay: membership changes in the identity provider apply when the token expires.

## Future, separate tasks (not blockers)

Integration with each real consuming application (Digital Twin, Law Agent, LRT, Meeting Agent and others), following
[CONSUMER_CONTRACT.md §8](CONSUMER_CONTRACT.md#8-checklist-for-a-real-integration-future-task-per-application). Only
then can a row be marked **[real app]**, for that application only.
