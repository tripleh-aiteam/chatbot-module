# Implementation checklist — 2.2.0

Each requirement from the implementation brief, with the code that meets it and the evidence.

**Scope:** `chatbot-module` is an independent product. It is built and verified with fictional projects, users and
documents and with clearly labelled example services. No consuming application (Digital Twin, Law Agent, LRT, Meeting
Agent or any other) is connected; each one is a separate, future integration task. What a consumer must supply:
[CONSUMER_CONTRACT.md](CONSUMER_CONTRACT.md).

**Status key:** ✅ done and checked · ⚠️ done with a stated limit · ⏳ not done.

**Verification levels** (never merged into one claim):
- **[example]** adapter contract verified with an example service shipped in this repository (dev IdP, FAKE upstream,
  example FastAPI service, in-test gateways, local Ollama models);
- **[real app]** verified against a real consuming application. **No row has this level yet.**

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
| 6 | Provider adapters | `packages/server/src/providers/*` | `units.test.ts` (mock); `http-adapters.test.ts` (legacy-talk, json, sse-text, openai-compatible) | ⚠️ Ollama is covered by code review only; no live model was called |
| 7 | RAG and storage adapters behind interfaces | `src/rag`, `src/storage`, `src/embeddings` | `units.test.ts` "finds the right document…"; `postgres.test.ts` "pgvector + full-text search…" | ⚠️ exact search, no ANN index yet |
| 8 | PostgreSQL + pgvector, migrations | `src/db/migrations/001_init.sql`, `src/db/migrator.ts`, `docker-compose.yml` | `postgres.test.ts` "migrations are idempotent" | ✅ |
| 9 | Local-disk attachments behind an interface | `src/attachments/index.ts` | `units.test.ts` "keeps files inside the storage root…"; `app.test.ts` attachment tests | ✅ |
| 10 | Vite showcase and examples | `apps/showcase`, `examples/` | e2e suite; `units.test.ts` "examples/projects.adapters.example.json is a valid projects file" | ✅ |

## Integration modes

| # | Requirement | Where | Evidence | |
|---|---|---|---|---|
| 11 | HTTP adapters for existing FastAPI backends | `providers/http-backend.ts`, `rag/index.ts` `HttpRetriever`, `examples/fastapi-adapter/main.py` | `http-adapters.test.ts` (fake upstream); `example-fastapi.test.ts` | ✅ [example]; no [real app] yet (future, per application) |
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
| 41 | HTTP adapter delegation (signed assertion, fail closed) and a FastAPI example | `auth/assertion.ts`, `HttpRetriever`, `examples/fastapi-adapter/main.py` | `adapter-identity.test.ts` (FAKE upstream); review `#adapter`; `example-fastapi.test.ts` runs the example service against real server-signed assertions | ✅ [example]; no [real app] yet |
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
| 61 | Generic HTTP search + answer adapters against a labelled example service, with per-user permissions | `examples/fastapi-adapter/main.py` | `npm run test:examples` (3 tests: answers as the verified user; Alice/Bob/other tenant see different documents; 401 without an assertion) | ✅ [example] |
| 62 | Real local LLM and embedding models inside the module | `providers/ollama.ts`, `embeddings` `OllamaEmbedder` | `npm run test:live` (embedding ordering; two queued questions answered in order with citations from the built-in store) with `gemma3:4b` and `qwen3.5` + `bge-m3` | ✅ [example] |
| 63 | Answer actions (navigation, tools) are stored with the answer and survive reload; run only on click | `db/migrations/004_message_actions.sql`, `Message.actions`, `visibleMessages` re-sanitizes | `app.test.ts` "actions in history (2.2)"; `ChatPanel.test.tsx` "actions run only on click…" (`onAction`, `commands`, unknown command ignored) | ✅ |
| 64 | Reuse shown through React, non-React embed and headless examples | `apps/showcase`, `examples/embed.html`, `examples/headless-*.mjs` | e2e suite; headless example runs | ✅ [example] |


## 2.2.0: installable packages and external consumers

| # | Requirement | Where | Evidence | Status |
|---|---|---|---|---|
| 65 | Tarballs from `npm pack`; contents inspected (export targets and declarations exist; no tests, keys, env files, logs, data, source maps; no workspace paths; only declared imports; browser package free of server code and Node built-ins; React only a peer) | `scripts/pack-check.mjs`, both `package.json` files (`files`, `exports`, `bin`, `engines`, clean builds) | `npm run pack:check` | ✅ |
| 66 | Reference backend installable and runnable outside the repository | `packages/server/src/cli.ts` (`chatbot-server start/migrate/seed/classify`), `config.ts` (paths from the current directory or `CHATBOT_BASE_DIR`), `projects.example.json`, package README | `npm run external:check`: installed backend migrates an isolated database and serves in `CHATBOT_ENV=production` | ✅ [example] |
| 67 | External React app (React 19 and React 18) installs only the tarball; panel + widget, custom theme, authenticated streaming, citations, Stop/Resume, queue order, reload, registered actions | `examples/consumers/react-app`, `e2e-external/external.spec.ts` | `npm run external:check` (TypeScript strict with `skipLibCheck: false`; exactly one React copy) | ✅ [example] |
| 68 | External plain HTML page loads the distributed embed; token callback; open/close; registered actions; unmount; hostile host CSS does not break the widget | `examples/consumers/html-app`, embed `:host{all:initial}` reset | `npm run external:check` | ✅ [example] |
| 69 | External headless Node client: sign-in, submit, live events, queue states, Stop/Resume, remove, idempotency, 401/403 errors; types resolve under NodeNext | `examples/consumers/headless` | `npm run external:check` (14 checks) | ✅ [example] |
| 70 | Accurate quickstart (backend, identity, React, HTML, headless, troubleshooting) | `docs/QUICKSTART.md`, package READMEs | followed by `external:check` | ✅ |
| 71 | Registry publication | `docs/PUBLISHING.md` (licence, registry, scope ownership, process) | — | ⏳ separate owner decision; packages stay `private` |
| 72 | Tested environments beyond Node 24 / Chrome / Windows | — | — | ⏳ Node 20, Firefox, Safari, Linux/macOS not tested yet |

## Product backlog against the original requirements

Status: **verified** (checked by tests or the external check) · **partial** (works with a stated gap) · **missing** ·
**optional** (not required for the product).

| Area | Status | What exists | What is missing |
|---|---|---|---|
| Installability and onboarding | partial | Tarballs, `chatbot-server` CLI, QUICKSTART, external React/HTML/headless check (rows 65–70) | Registry publication (decision), container image, more tested platforms |
| Flexible layouts, theme and component customization | partial | Panel and widget (position, width, height, responsive `min()` sizing), `theme` (colour, radius, font), `style`/`className`, `headerExtra`, en/ko | Custom message renderers or slots, dark mode tokens, full CSS-variable theming |
| Markdown, code blocks, copy, edit, retry | partial | Plain text with line breaks; edit and remove **queued** messages; Retry/Skip for failed answers | Markdown and code-block rendering, copy button, editing a **sent** message |
| Local and cloud providers | verified | `ollama` (live test), `openai-compatible` and `http` adapters (tests with fake gateways), `mock` | Native Anthropic/Gemini adapters (reachable through OpenAI-compatible gateways) |
| Eligible fallback, cooldown, retries, deadlines, budgets | partial | Run deadline (`maxRunMs`), upstream timeouts, lease recovery, explicit Retry, client transport retries for submit, per-project rate limit, `maxActivePerOwner`, queue limit | Provider fallback chain with eligibility and cooldown, token or cost budgets per user/project |
| RAG evidence, token budgeting, citations, evaluation | partial | Permission filter before ranking, vector + keyword (RRF), chunking, `topK`, numbered citations with revocation handling, history count limit, live test with a real embedder | Token budget for context, evidence completeness checks, a retrieval evaluation set and metrics |
| PDF / Office extraction and images | missing | Text-like files are read; PDF and images are accepted and stored | PDF and Office text extraction, image understanding (vision models), antivirus hook |
| Voice, transcription, speech | missing in v2 | Legacy 1.x `ChatbotOverlay` only | v2 voice input and speech output |
| Menu registry, navigation, authorized tools | partial | `navigate` and `ui_command` actions, sanitized, stored, run only on click through the host's `onAction` / registered `commands` (verified externally) | A declared menu registry per project, server-side authorization of tool calls, tools with server effects |
| Conversation export, deletion, retention | missing | Document deletion; queue item removal | Delete and export a conversation or a user's data, retention per project, attachment clean-up |
| Multi-server operation | partial | Queue claims, leases and fencing are safe across processes (PostgreSQL) | Shared rate limiter and JWKS cache, live tokens across processes (tabs elsewhere see text each ~1.5 s) |
| Monitoring, backup, restoration | partial | `/v1/health`, structured logs, durable PostgreSQL storage | Metrics, alerts, documented and tested backup and restore for the chatbot database and attachments |
| Search at scale (ANN / HNSW) | optional until measured | Exact search | Add only with collection-size and latency evidence |
| GraphRAG, autonomous agents | optional | — | Not required |

## Next stage, inside chatbot-module (prioritized)

**P1**
1. **Data lifecycle:** delete and export a conversation and a user's data, retention per project, attachment clean-up.
2. **Answer presentation:** safe Markdown and code blocks, copy, edit and resend a sent message.
3. **Multiple instances:** a shared rate limiter and JWKS cache, live tokens across processes.
4. **Backup and restore** of the chatbot database and attachments, documented and tested; basic metrics.

**P2**
5. **Attachments:** PDF and Office text extraction, images for vision-capable models, antivirus hook.
6. **Provider fallback** with eligibility and cooldown, and token or cost budgets.
7. **RAG quality:** context token budget, retrieval evaluation set.
8. **Operations:** admin API/UI for paused conversations; container image for the server.

**P3**
9. **Voice** in v2.
10. **Dev runner:** `npm run dev` does not notice when the API crashes under `tsx watch`.

Known limits that stay: membership changes in the identity provider apply when the token expires.

## Future, separate tasks (not blockers)

Integration with each real consuming application (Digital Twin, Law Agent, LRT, Meeting Agent and others), following
[CONSUMER_CONTRACT.md §8](CONSUMER_CONTRACT.md#8-checklist-for-a-real-integration-future-task-per-application). Only
then can a row be marked **[real app]**, for that application only.
