# @triple-h/chatbot — reusable, project-aware chatbot platform (2.9.0)

A reusable chat module, built and verified as an **independent product**, so no application builds its own
chatbot again. Applications such as Digital Twin, Law Agent, LRT/HRT or Meeting Agent are possible future
consumers; none of them is connected, required or built into the shared code. Development and tests use fictional
projects, users and documents, and clearly labelled example services
([docs/CONSUMER_CONTRACT.md](docs/CONSUMER_CONTRACT.md)). Each application is a **project** with its own model provider,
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

### Identity (2.1)

The projects in `projects.json` are **demo** projects.
- **What demo means:** demo projects run only with `CHATBOT_ENV=development` and `CHATBOT_ALLOW_DEMO_AUTH=true`
  (`npm run dev` sets both when they are missing and says so). The user is unverified, and the UI and
  `/v1/health` label them.
- **Production:** the API defaults to production, which refuses demo projects.
- **Real deployments:** use `auth.kind = "verified"` (JWT and/or a trusted backend). See
  [docs/SECURITY.md](docs/SECURITY.md).

### Local security review pages (fictional users, real verification)

```bash
npm run auth:dev-setup        # once: creates FICTIONAL development keys in .data/dev-auth (gitignored)
npm run dev                   # now also starts the fictional sign-in service and a FAKE upstream
```

Then open <http://127.0.0.1:4310/review.html>. It has seven sections, each running checks against the real API:
`#auth`, `#isolation`, `#documents`, `#revocation`, `#adapter`, `#queue` and `#lifecycle`.

- **Users:** Alice, Bob, Carol (admin), Dana (not a member) and Mallory (another tenant). All are fictional.
- **Tokens:** the user switcher only asks the local dev IdP (port 4313) to sign a token, and the API verifies that
  token.
- **Section 5** uses a FAKE upstream (port 4312).

**Message queue (2.2, server-side):** in every chat panel you can keep sending while an answer is generated. The
server stores the messages (PostgreSQL), answers them one at a time in order, and keeps going when the tab closes.
Stop, failures and expired sign-ins pause the conversation until the user presses Resume, Retry or Skip.
<http://127.0.0.1:4310/review.html#queue> runs the queue scenarios (sequential, Stop/Resume, failure and recovery,
edit/remove, refresh, two tabs, sign-in expiry, permission change) with development-only fault injection, and lists
the manual steps.

**Export, deletion and retention (2.3):** the panel's **Conversation ▾** menu exports the conversation as JSON or
Markdown and deletes it after a confirmation. Retention is per project, opt-in, and starts only after an operator
confirms the dry-run count (`chatbot-server retention plan|activate|run`).
<http://127.0.0.1:4310/review.html#lifecycle> runs export, delete with queued messages, delete during generation,
clean-up failure and recovery, and retention dry run and apply, with development-only controls.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | API + showcase on loopback (4311 / 4310, or the next free ports) |
| `npm run build` | Library (ESM + types), embed bundle, server, showcase |
| `npm run typecheck` | `tsc --noEmit` in every workspace |
| `npm test` | Unit and integration tests (Vitest). PostgreSQL tests run when `TEST_DATABASE_URL` is set |
| `npm run test:live` | Opt-in: real local models through Ollama (`gemma3:4b` + `bge-m3` by default; `LIVE_OLLAMA_URL`, `LIVE_CHAT_MODEL`, `LIVE_EMBED_MODEL`) |
| `npm run test:examples` | Opt-in: the HTTP adapters against the example FastAPI service (needs Python with fastapi, uvicorn, pyjwt[crypto]) |
| `npm run pack:check` | Clean build + `npm pack` of both packages into `.data/pack`, then inspect the tarball contents (publishes nothing) |
| `npm run external:check` | Install the tarballs into fresh apps **outside** the repository (React 19, React 18, plain HTML, headless, reference backend) and test them; `-- --keep` leaves them running |
| `npm run external:serve` | Start the already-installed external apps again (React 4510, React 18 4530, HTML 4520, API 4511, fictional sign-in 4513) |
| `npm run test:e2e` | Playwright tests against a real API + showcase on 4320/4321 (`E2E_STORAGE=postgres` for the database) |
| `npm run verify` | Runs, in order: typecheck, tests, build, e2e (memory), then PostgreSQL up/migrate/seed, database tests and e2e (postgres) |
| `npm run db:up` / `db:down` | Start / stop the development database (`docker-compose.yml`) |
| `npm run db:migrate` | Apply pending migrations (`packages/server/src/db/migrations/*.sql`) |
| `npm run db:seed` | Load fictional demo documents (idempotent) |
| `npm run db:classify -- --list` | List legacy documents that migration 002 left `unclassified`; classify them explicitly (see MIGRATION.md) |
| `chatbot-server retention plan\|activate\|run\|deactivate`, `cleanup status\|run`, `deletions export\|reapply` | Data lifecycle operations (PostgreSQL; see [docs/DATA_LIFECYCLE.md](docs/DATA_LIFECYCLE.md#8-operator-commands)) |
| `npm run auth:dev-setup` | Create FICTIONAL development sign-in keys for the review pages (refuses production; `--force` replaces) |

## Use it in a project

Step by step, from the packed tarballs: [docs/QUICKSTART.md](docs/QUICKSTART.md). The packages are not on a registry
yet ([docs/PUBLISHING.md](docs/PUBLISHING.md)).

```tsx
// React host (verified project): a short-lived token from your own sign-in
import { ChatWidget } from "@triple-h/chatbot/react";
<ChatWidget baseUrl="http://127.0.0.1:4311" projectId="your-project" getToken={({ forceRefresh }) => session.chatbotToken(forceRefresh)} />
```

```html
<!-- any page; myChatbotToken is a global function returning a short-lived token -->
<script src="/static/chatbot-embed.js" data-base-url="http://127.0.0.1:4311" data-project-id="your-project" data-token-function="myChatbotToken" defer></script>
```

```ts
// headless (custom UI, scripts, other frameworks)
import { ChatClient } from "@triple-h/chatbot/client";
const client = new ChatClient({ baseUrl, projectId: "your-project", getToken });
await client.stream({ message: "Summarise the memo" }, { onToken: (d) => render(d) });
// or the server queue: client.submit(cid, { clientSubmissionId, message }) + client.watch(cid, …)
// (examples/headless-queue.mjs)
```

## Documentation

- [docs/QUICKSTART.md](docs/QUICKSTART.md): install the tarballs and connect a backend, identity, React, plain HTML or headless code.
- [docs/PUBLISHING.md](docs/PUBLISHING.md): registry publication is a separate decision (licence, registry, scope ownership).
- [docs/CONSUMER_CONTRACT.md](docs/CONSUMER_CONTRACT.md): what a consuming application must supply, and the capability labels (Adapter-tested, Real-local-model-tested, Real-cloud-provider-tested, External-consumer-tested, Not tested).
- [docs/DATA_LIFECYCLE.md](docs/DATA_LIFECYCLE.md): data inventory, export, deletion, file clean-up, retention, restore without resurrection, and what deletion does not reach.
- [INTEGRATION.md](INTEGRATION.md): adding a project, providers, adapters to existing backends, React, embed, headless.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): the v2 HTTP + SSE protocol, including the message queue.
- [docs/RAG.md](docs/RAG.md): knowledge evidence, context budget, citation check and the evaluation set.
- [docs/FILES.md](docs/FILES.md): reading uploaded files (PDF, Word, Excel, PowerPoint), limits, refusals and the OCR hook.
- [docs/VOICE.md](docs/VOICE.md): voice input (record, check the transcript, send) and read-aloud; services, limits, privacy, browser permissions and what was tested.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): boundaries, data flow, storage, decisions.
- [docs/SECURITY.md](docs/SECURITY.md): identity, document permissions, revocation, the upstream delegation contract, and what is not protected yet.
- [MIGRATION.md](MIGRATION.md): 2.2 → 2.3 (migration 005, retention activation), 2.1 → 2.2 (message queue: migration 003, restart behaviour, recovery commands), 2.0 → 2.1 and 1.x → 2.0.
- [CHANGELOG.md](CHANGELOG.md).
- [docs/IMPLEMENTATION_CHECKLIST.md](docs/IMPLEMENTATION_CHECKLIST.md): every requirement mapped to code and evidence.
- [docs/LEGACY_1x_INTEGRATION.md](docs/LEGACY_1x_INTEGRATION.md): the 1.x guide.
