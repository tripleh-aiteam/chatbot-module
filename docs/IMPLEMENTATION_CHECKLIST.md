# Implementation checklist — 2.1.0

Each requirement from the implementation brief, with the code that meets it and the evidence.

**Status key:** ✅ done and checked · ⚠️ done with a stated limit · ⏳ not done.

**Commands used as evidence:**
- `npm run verify`, which runs:
  - typecheck;
  - unit and integration tests;
  - the build;
  - e2e in memory mode;
  - with Docker running: database migrate and seed, the PostgreSQL integration tests, and e2e in PostgreSQL mode.
- `npm test`
- `npm run test:e2e`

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
| 11 | HTTP adapters for existing FastAPI backends | `providers/http-backend.ts`, `rag/index.ts` `HttpRetriever`, `examples/fastapi-adapter/main.py` | `http-adapters.test.ts` (fake upstream) | ⚠️ the example's field names are placeholders; not run against the real Digital Twin, Law Agent or VIP |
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
| 41 | HTTP adapter delegation (signed assertion, fail closed) and a FastAPI example | `auth/assertion.ts`, `HttpRetriever`, `examples/fastapi-adapter/main.py` | `adapter-identity.test.ts` (FAKE upstream); review `#adapter`; the FastAPI example was run against real server-signed assertions | ⚠️ not run against the real Digital Twin (see SECURITY.md §4) |
| 42 | Versioned migration, tested on existing records; classification path | `db/migrations/002_identity_permissions.sql`, `db/classify.ts` | `postgres.test.ts` migration 002 test | ✅ |
| 43 | Client message queue (type while an answer streams) | `useChat` queue, `ChatPanel` queued list | `ChatPanel.test.tsx` queue tests; e2e `review.spec.ts` | ✅ |

## Not done yet

- **Search scale:** an ANN index (HNSW) per embedding model; search is currently exact.
- **Real identity provider:** connect a real IdP and the real Digital Twin search (see SECURITY.md §4). Only the
  fictional dev IdP and the FAKE upstream have been exercised.
- **Multiple instances:** a shared rate limiter and JWKS cache.
- **Attachments:** PDF, Office and image text extraction; antivirus scanning.
- **Data management:** retention and deletion endpoints.
- **Voice:** transcription and speech are not in v2 yet (they remain in `ChatbotOverlay`).
- **Real projects:**
  - run the adapters against the real Digital Twin, Law Agent and VIP backends (Digital Twin search needs a service
    token);
  - extract the VIP backend.
- **Dev runner:** `npm run dev` does not notice when the API process crashes under `tsx watch`; restart it by hand.
