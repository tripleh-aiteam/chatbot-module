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


## Next stage, inside chatbot-module (prioritized)

**P1**
1. **Installable distribution:** both packages are `private`. Publish-ready `@triple-h/chatbot` (and a server image
   or package), `npm pack` checks, and a consumer test **outside** this monorepo (a fresh fictional host app that
   installs the packed tarballs).
2. **Data lifecycle:** there is no endpoint to delete a conversation, export a user's data or apply retention. Add
   owner-scoped delete/export, a retention setting per project, and attachment clean-up.
3. **Multiple instances:** a shared rate limiter and JWKS cache, and live tokens across processes (today tabs on
   another process see text at each heartbeat, about 1.5 s).

**P2**
4. **Attachments:** PDF and Office text extraction (PDF is accepted but not read), antivirus hook.
5. **Search scale:** an ANN index (HNSW) per embedding model; search is exact today.
6. **Operations:** admin API/UI for paused conversations, per-tenant fairness beyond `maxActivePerOwner`.

**P3**
7. **Voice** in v2 (still only in `ChatbotOverlay`).
8. **Dev runner:** `npm run dev` does not notice when the API crashes under `tsx watch`.

Known limits that stay: membership changes in the identity provider apply when the token expires.

## Future, separate tasks (not blockers)

Integration with each real consuming application (Digital Twin, Law Agent, LRT, Meeting Agent and others), following
[CONSUMER_CONTRACT.md §8](CONSUMER_CONTRACT.md#8-checklist-for-a-real-integration-future-task-per-application). Only
then can a row be marked **[real app]**, for that application only.
