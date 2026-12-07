# @triple-h/chatbot — reusable, project-aware chatbot platform (2.0.0)

One chat platform for every Triple H application (Digital Twin, Law Agent, LRT/HRT, Meeting Agent, VIP and others),
so no project builds its own chatbot again. Each application is a **project** with its own model provider,
knowledge source, prompt and allowed origins. Projects can also keep their existing backend: the reference server
reaches it through HTTP adapters.

| Part | Where | What it is |
|---|---|---|
| Client + protocol | `packages/chatbot` → `@triple-h/chatbot/client`, `/protocol` | Framework-independent headless client (browsers and Node 20+) and the v2 wire contract. No React, no server code. |
| React UI | `@triple-h/chatbot/react` | `ChatPanel` (inline), `ChatWidget` (floating), `useChat` (hook). Self-styled; no Tailwind needed. |
| Legacy 1.x UI | `@triple-h/chatbot` → `ChatbotOverlay`, `ask`, `askStreaming` | Kept for existing 1.x integrations. The generated-code `script` action is removed. |
| Universal embed | `packages/chatbot/dist/embed/chatbot-embed.js` | One `<script>` for non-React pages (Jinja, Flask, plain HTML). React bundled inside, Shadow DOM. |
| Reference backend | `packages/server` (`@triple-h/chatbot-server`) | Fastify API, PostgreSQL + pgvector, providers, RAG, local-disk attachments, migrations, fixtures. |
| Showcase | `apps/showcase` | Vite app: chat panel, project switcher, headless demo, embed demo. |
| Examples | `examples/` | Adapter configs for existing backends, a FastAPI sample, a headless Node script, an embed page. |

Browser packages never contain server credentials or server-only dependencies. Server keys live only in the server's
environment and are referenced from `projects.json` as `"env:NAME"`.

## Quick start

Needs Node 20.11+ and, for real persistence, Docker.

```bash
npm install

# real persistence (PostgreSQL + pgvector in Docker, loopback only)
cp .env.example .env          # no secrets inside; matches docker-compose.yml
npm run db:up                 # start PostgreSQL 17 + pgvector on 127.0.0.1:5434
npm run db:migrate            # apply SQL migrations
npm run db:seed               # load FICTIONAL demo documents
npm run dev                   # API + showcase
```

- Showcase: <http://127.0.0.1:4310>.
- API: <http://127.0.0.1:4311>.

If either port is taken, `npm run dev` picks the next free one and prints the real URLs. It never stops other
processes.

**No Docker?** Run `npm run dev` without a `.env` file and the API starts in **memory demo mode**:
- the console, `GET /v1/health`, the showcase and every chat window say that nothing is saved;
- fictional demo documents are loaded at start;
- everything is lost when the API stops.

All projects in `packages/server/projects.json` use the **deterministic mock provider**, so no API key or model is
needed. To use a real model, see [INTEGRATION.md](INTEGRATION.md#3-choose-a-provider).

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | API + showcase on loopback (4311 / 4310, or the next free ports) |
| `npm run build` | Library (ESM + types), embed bundle, server, showcase |
| `npm run typecheck` | `tsc --noEmit` in every workspace |
| `npm test` | Unit and integration tests (Vitest). PostgreSQL tests run when `TEST_DATABASE_URL` is set |
| `npm run test:e2e` | Playwright tests against a real API + showcase on 4320/4321 (`E2E_STORAGE=postgres` for the database) |
| `npm run verify` | Runs, in order: typecheck, tests, build, e2e (memory), then PostgreSQL up/migrate/seed, database tests and e2e (postgres) |
| `npm run db:up` / `db:down` | Start / stop the development database (`docker-compose.yml`) |
| `npm run db:migrate` | Apply pending migrations (`packages/server/src/db/migrations/*.sql`) |
| `npm run db:seed` | Load fictional demo documents (idempotent) |

## Use it in a project

```tsx
// React host
import { ChatWidget } from "@triple-h/chatbot/react";
<ChatWidget baseUrl="http://127.0.0.1:4311" projectId="digital-twin" userId={currentUser.id} />
```

```html
<!-- any page -->
<script src="/static/chatbot-embed.js" data-base-url="http://127.0.0.1:4311" data-project-id="meeting-agent" defer></script>
```

```ts
// headless (custom UI, scripts, other frameworks)
import { ChatClient } from "@triple-h/chatbot/client";
const client = new ChatClient({ baseUrl, projectId: "law-agent", userId });
await client.stream({ message: "Summarise the memo" }, { onToken: (d) => render(d) });
```

## Documentation

- [INTEGRATION.md](INTEGRATION.md): adding a project, providers, adapters to existing backends, React, embed, headless.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): the v2 HTTP + SSE protocol.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): boundaries, data flow, storage, decisions.
- [docs/SECURITY.md](docs/SECURITY.md): what the reference server does and does not protect.
- [MIGRATION.md](MIGRATION.md): 1.x → 2.0.
- [CHANGELOG.md](CHANGELOG.md).
- [docs/IMPLEMENTATION_CHECKLIST.md](docs/IMPLEMENTATION_CHECKLIST.md): every requirement mapped to code and evidence.
- [docs/LEGACY_1x_INTEGRATION.md](docs/LEGACY_1x_INTEGRATION.md): the 1.x guide.
