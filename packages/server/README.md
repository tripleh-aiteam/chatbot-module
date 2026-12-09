# @triple-h/chatbot-server

Reference backend for `@triple-h/chatbot`: Fastify, PostgreSQL + pgvector, verified identity (JWT / JWKS / service
keys), permission-aware knowledge (RAG), a server-side message queue, and providers (mock, Ollama,
OpenAI-compatible, HTTP adapters to an application's own backend).

Step-by-step setup: [docs/QUICKSTART.md](https://github.com/tripleh-aiteam/chatbot-module/blob/main/docs/QUICKSTART.md).
What an application must supply: [docs/CONSUMER_CONTRACT.md](https://github.com/tripleh-aiteam/chatbot-module/blob/main/docs/CONSUMER_CONTRACT.md).

## Install

Not published to a registry yet. Install both packed tarballs together (the server depends on the browser package
for the shared protocol):

```sh
npm install ./triple-h-chatbot-server-2.4.0.tgz ./triple-h-chatbot-2.4.0.tgz
```

Requires Node ≥ 20.11 and PostgreSQL with the `vector` extension (pgvector), for example `pgvector/pgvector:pg16`.

## Run

```sh
cp node_modules/@triple-h/chatbot-server/projects.example.json projects.json   # then edit it
export DATABASE_URL=postgres://user:password@127.0.0.1:5432/chatbot
npx chatbot-server migrate     # creates or upgrades the schema (needs permission to CREATE EXTENSION vector)
npx chatbot-server start       # listens on 127.0.0.1:4311
```

`npx chatbot-server --help` lists the commands and settings. Relative paths (`.env`, `projects.json`, `file:` keys,
attachments) are resolved from the current directory, or from `CHATBOT_BASE_DIR`.

| Variable | Default | |
|---|---|---|
| `CHATBOT_PROJECTS_FILE` | `./projects.json` | one or more files, comma-separated |
| `DATABASE_URL` | — | required for `postgres` storage |
| `CHATBOT_STORAGE` | `postgres` | `memory` keeps nothing (demo only) |
| `CHATBOT_ENV` | `production` | `development` allows demo identity and fault injection |
| `CHATBOT_HOST` / `CHATBOT_API_PORT` | `127.0.0.1` / `4311` | |
| `CHATBOT_ATTACHMENTS_DIR` | `./.data/attachments` | |
| `CHATBOT_RETENTION_INTERVAL_MINUTES` | `60` | how often **activated** retention policies run; `0` = only from the CLI |
| `CHATBOT_CLEANUP_INTERVAL_SECONDS` | `30` | attachment-file clean-up poll after deletions |

### Data lifecycle (PostgreSQL)

```sh
npx chatbot-server retention plan --project <id>                  # dry run: what a policy would delete, and the TOTAL
npx chatbot-server retention activate --project <id> --confirm N  # N must equal that TOTAL; nothing expires before this
npx chatbot-server retention run | deactivate --project <id>
npx chatbot-server cleanup status | run [--retry-now]             # file clean-up jobs left by deletions
npx chatbot-server deletions export --out ledger.json             # before restoring a backup
npx chatbot-server deletions reapply --in ledger.json             # after restoring: deleted conversations stay deleted
```

See `docs/DATA_LIFECYCLE.md` in the repository. Deletion does not reach logs, backups or text already sent to a
model provider. This is not a legal compliance certification.

In production, user tokens are verified with a `publicKey` (`"file:keys/idp.public.pem"` or `"env:NAME"`), a local
`jwksFile`, or an **https** `jwksUrl`. Demo identity, development keys and fault injection are refused.

## Licence

`UNLICENSED` (private). Not for publication until the owner decides on a licence and registry.
