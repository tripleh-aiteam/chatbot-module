# Security model of the reference server (2.2)

This page is for engineers who integrate or operate the chatbot server. It covers identity, document permissions,
upstream delegation, and what is still missing.

## 1. Identity: who is asking

Every project in `projects.json` must declare `auth`. There are two kinds.

| `auth.kind` | Who may use it | How the user is known |
|---|---|---|
| `verified` | any deployment | a verified JWT, or a trusted host backend (server-to-server) |
| `demo` | development only: `CHATBOT_ENV=development` **and** `CHATBOT_ALLOW_DEMO_AUTH=true` | the unverified `x-chatbot-user` header, prefixed `demo:` |

The server refuses to start when the policy does not allow the configured projects. Nothing falls back to anonymous
access.

- `CHATBOT_ENV` defaults to `production`. Production refuses demo projects, JWT configs marked `devOnly`, and plain
  `http` JWKS URLs (plain `http` is accepted only for loopback in development).
- Demo identity is labelled: `ProjectInfo.auth.mode = "demo"`, `/v1/health` lists `auth.demoProjects`, and the chat
  panel shows "Demo identity: not signed in".
- The removed 2.0 kinds `none` and `bearer` are refused with a pointer to [MIGRATION.md](../MIGRATION.md).

### 1a. Verified JWT (browsers, apps, headless clients)

The client sends `Authorization: Bearer <token>`. The server verifies it with `jose`:

- **Signature:** a public key only (`publicKey` PEM, `jwksFile`, or `jwksUrl`). Shared secrets are not supported.
- **Algorithm:** an explicit allowlist of asymmetric algorithms (`RS*`, `PS*`, `ES*`, `EdDSA`). `none` and `HS*`
  never pass.
- **Claims:** `iss` and `aud` must match; `exp` and `sub` are required; `nbf` is honoured; clock tolerance defaults
  to 30 s; `maxTokenAgeSeconds` is optional.
- **JWKS:** fetched lazily and cached (`cacheMaxAgeMs`, default 10 min). An unknown `kid` triggers at most one
  refetch per `cooldownMs` (default 30 s); timeouts default to 5 s. Key rotation therefore needs no restart. If the
  JWKS is unreachable, the answer is `503 auth_unavailable`, never "let it through".
- **Membership:** the project id in the URL is not proof of membership. The token must list the project in its
  `chatbot_projects` claim (claim names are configurable). If `auth.tenant` is set, the token's `tenant` must equal
  it.
- **Ignored input:** `x-chatbot-user` is ignored for verified projects.

The principal the server works with is `{ subject, tenantId, projectId, roles, groups, method }`. Roles and groups
come only from the verified token or a trusted backend, never from the request body or the message text.

### 1b. Trusted host backend (server-to-server)

`auth.services[]` lists backends by `id`. Their keys are `env:` or `file:` references; comma-separated values allow
rotation. Keys must be at least 24 characters and are compared as SHA-256 digests in constant time.

- **Project-scoped:** a key works only for the project that lists it. Using it on another project gives 401.
- **Acting as itself:** the backend's subject is `service:<id>` with its configured `roles`, for example a connector
  that ingests documents.
- **Acting for a user:** requires `allowDelegation`. The backend sends `x-chatbot-on-behalf-of: <sub>`.
  - Roles come from `x-chatbot-on-behalf-of-roles`, filtered by `delegatedRoles`.
  - Groups come from `x-chatbot-on-behalf-of-groups`, and only when `allowGroups` is set.
  - The tenant is the service's or the project's tenant, never one chosen per request.
- **Never from browsers:**
  - A service key that arrives with an `Origin` header is refused, because it has leaked.
  - CORS does not allow the delegation headers.
  - CORS is a browser rule, not authentication: the server checks identity on every request regardless.

### 1c. Status codes

| Status | Codes | When |
|---|---|---|
| 401 + `WWW-Authenticate: Bearer` | `unauthenticated`, `token_expired`, `invalid_user` | missing, malformed, expired or invalid credential |
| 403 | `not_a_member`, `forbidden`, `browser_ingest_disabled` | identity is valid but not allowed |
| 404 | `not_found`, `document_not_found` | the record does not exist **or** the caller may not read it (existence is not revealed) |
| 503 | `auth_unavailable`, `knowledge_unavailable` | the key set or the knowledge source cannot be checked; the request fails closed |

Clients:
- After a 401 the clients show a reconnect state. Chat requests are **never** retried automatically, because a
  generation might be repeated.
- Read-only GETs are retried once with a refreshed token.
- Messages queued while an answer streams stay queued, unsent, until the user reconnects.

## 2. Document permissions (built-in knowledge)

Each document has a tenant, project, **namespace** and **visibility**:

| Visibility | Who can read |
|---|---|
| `private` (the default for new documents) | the owner |
| `restricted` | the owner, plus the listed `users` and/or `groups` |
| `project` | every member of the project in that tenant |
| `unclassified` (legacy rows only) | nobody, until an operator classifies them |

### Who may do what

| Action | Who | Default roles |
|---|---|---|
| ingest | users with an `ingestRoles` role | `contributor`, `admin` |
| publish project-wide | users with a `publishRoles` role | `admin` |
| manage (replace, change access, grant/revoke, delete) | the owner (project-visible documents also need the publish role); admins (`adminRoles`) for project-visible documents only | — |

An admin cannot read or manage another user's private document.

### Rules

- **Source ids are namespaced.** A document's identity is `(tenant, project, namespace, sourceId)`, where the
  namespace is one of `user:<sub>`, `connector:<serviceId>`, `fixture:demo` or `operator:classified`. Reusing
  someone else's `sourceId` creates *your own* document; it can never overwrite theirs.
- **Filter before top-k.** Vector search, keyword search and the fused (RRF) ranking only see rows the caller may
  read: the SQL `WHERE` clause applies before `LIMIT`. Unreadable text therefore never reaches ranking, citations,
  previews, the model prompt or the logs. The memory store applies the same rule, and the test suite runs the same
  scenarios against both stores.
- **Re-checked on open.** `GET /documents/:id` checks access every time and returns 404 when access is missing or
  the document is gone.
- **Browser management is opt-in.** Browser management of documents requires `allowBrowserIngest`; otherwise
  documents are managed server-to-server.

## 3. History after revocation or deletion

Every assistant answer stores its provenance:

- `sourceRefs`: `doc:<id>` for built-in documents and `ext:<id>` for upstream sources. The list also includes the
  references of every earlier answer that was in the model's history, so an answer that repeated protected content
  inherits its dependencies.
- `provenance`: `tracked`, or `unknown` for answers saved before 2.1.

On each new turn:

- An earlier answer whose sources are no longer all readable by this user is replaced in the model input by a
  placeholder ("withheld because a source is no longer available"). `unknown` answers are always withheld.
- Upstream sources are checked through `rag.accessCheckUrl`. Without that URL, or when the check fails, answers
  that depend on upstream sources are withheld.
- The stored text is **not** erased. The user still sees what was shown before. In `GET …/messages`, a citation
  whose source is gone is marked `available: false` and its snippet is emptied.

**In-progress boundary.** Permissions are checked when a turn starts: retrieval, then history filtering, then the
model call. If access is revoked while that answer is streaming, the answer is finished with the evidence it already
had. Its provenance is recorded, so from the next turn on it is withheld like any other dependent answer. Nothing
already sent to a screen is recalled.

## 4. Upstream delegation contract (HTTP RAG and HTTP provider)

When a verified project uses `rag.kind = "http"` or `provider.kind = "http"`, or declares a server tool (2.8,
[ACTIONS.md](ACTIONS.md)), the upstream must learn who is asking without receiving the user's own credential.

- The browser's token is **never forwarded**.
- With `identity.mode = "signed-assertion"`, the server signs a short-lived JWT for each call:
  - signed with the server's own private key (`signingKey`, PKCS#8 PEM; `ES256`, `ES384`, `EdDSA`, `RS256` or
    `PS256`);
  - `aud` = the configured upstream audience, so it is useless at any other service;
  - `iss` = `triple-h-chatbot` (configurable);
  - claims `sub`, `tenant`, `project`, `roles`, `groups`, `method`, `purpose` (`search`, `access-check`,
    `chat` or `tool`), `iat`, `exp` (60 s by default) and `jti`.
- The upstream must:
  1. verify the signature with the server's public key, plus the algorithm, `iss`, `aud` and `exp`;
  2. apply **its own** permissions for that subject **before** ranking;
  3. answer 401/403 when it cannot.
- The chatbot fails closed:
  - an upstream refusal (401/403) and an outage both stop the turn with `503 knowledge_unavailable`;
  - the reason is logged, never any document text;
  - there is no fallback to project-wide search or to answering without knowledge.
- `identity.mode = "none"` must be written explicitly, and only for upstreams that hold no per-user data. Server
  tools always require `signed-assertion`.
- A server tool's endpoint must apply its own permissions too: the chatbot decides what is **offered**, the
  application decides what is **allowed**. A refusal (401/403) is shown to the user as `tool_refused`; nothing is
  retried.

Examples:
- [examples/fastapi-adapter/main.py](../examples/fastapi-adapter/main.py) is a working FastAPI upstream that
  verifies assertions with PyJWT.
- `scripts/fake-upstream.mjs` is the FAKE upstream used by the review pages.

### What a real consuming application must provide (future integration work)

The module is complete without any real application. When an application is integrated (a separate task per
application), its owner provides:

1. **The identity provider:** issuer, audience, JWKS URL, algorithms, and the claims that carry tenant, projects,
   roles and groups. Or: the application's backend calls the chatbot server-to-server (service key plus
   `x-chatbot-on-behalf-of`).
2. **Its search service, if it keeps one:** verify the assertion, filter by the user's permissions **before**
   ranking, and expose the access check (`POST { source_ids } → { accessible }`).
3. **The mapping from its sources to `sourceId`, and the revocation rules** (for example, an archived or deleted
   source must become inaccessible).
4. **Key custody:** where the assertion signing key and the service keys live (a secret store or mounted files),
   and the rotation procedure.
5. **A production `CHATBOT_ENV`, with no demo projects.**

Verified so far **with example services only**: the FAKE upstream (`review-adapter`, `adapter-identity.test.ts`)
and the example FastAPI service (`npm run test:examples`). See [CONSUMER_CONTRACT.md](CONSUMER_CONTRACT.md).

## 5. Other protections (unchanged from 2.0)

- **Loopback by default** (`CHATBOT_HOST=127.0.0.1`). The database port is bound to 127.0.0.1.
- **Origin policy.** Each project lists its exact origins and `"*"` is refused. Requests from other origins get 403
  before any work. Origins are not identity.
- **Secrets stay on the server.**
  - Keys and URLs in project files are `env:` or `file:` references.
  - `GET /v1/projects/:id` returns no prompts, URLs, headers or keys.
  - Browser bundles contain no server code or keys.
  - Tokens never go in URLs.
- **Log redaction.** Logs redact `authorization`, `cookie`, `x-chatbot-user` and the delegation headers.
- **No generated-code execution.** Actions are whitelisted and run only on a user click.
- **Limits.**
  - Request body: 1 MB.
  - Message: 8,000 characters.
  - Documents: 200,000 characters.
  - Rate limit: per IP and project, applied before authentication so that credential guessing is throttled too.
    The default is 60 per minute; the local review projects raise it because every fictional user shares 127.0.0.1.

## 5a. Queued messages (2.2)

A queued message runs later, possibly after the user closed the tab. These rules keep it from doing anything the
user could not do at that moment.

- **Every operation is authorized.** Read, submit, edit, remove, clear, Stop, Resume, Retry, Skip and the event
  stream all need the verified owner of the conversation. Anyone else (another user, another tenant) gets `404`.
- **Authorization window.** Each authenticated queue request of the owner stores an identity snapshot (subject,
  tenant, project, roles, groups, method) and a "valid until" time: the token's `exp`, or 5 minutes for demo and
  service identities. **The token itself is never stored.** An item may start only inside that window.
- **Expired sign-in pauses; it never repeats.** If the window has passed when the next item would start, the
  conversation pauses with `auth_required`. Signing in again does not resume it on its own: the user presses Resume
  (an explicit action) with a valid token.
- **No clock tolerance for starting work.** The JWT check accepts a little clock skew (`clockToleranceSeconds`,
  default 30). Submit, Resume, Retry and Skip additionally require that `exp` has not passed, so a just-expired
  token can read but cannot start anything (`401 token_expired`).
- **Re-checked at start, not at submit.** When an item starts, the worker checks:
  - the identity snapshot against the project's **current** configuration (tenant, auth mode, the service still
    being allowed);
  - that the conversation and the attachments still belong to the owner;
  - the evidence, retrieved with the document permissions in force **then**. A document unshared while a message
    waits is not used.

  Membership comes from the token (`chatbot_projects` claim). A membership change made in the identity provider
  therefore takes effect when the authorization window ends, at the latest at the token's expiry. Keep tokens short.
- **Nothing sensitive in queue records.** Items store the user's message, attachment ids and non-sensitive options
  (`context` is capped at 4 KB). Assembled prompts, retrieved evidence and tokens are never stored
  (`queue.test.ts` checks the records for a token, a marker document text and `Bearer`).
- **Partial text of a lost run** stays `streaming` with provenance `unknown` and is never sent to the model as
  history, so it cannot bypass a later revocation.
- **Fault injection is development-only.** The mock provider's `faults` option (`[slow]`, `[fail]`,
  `[fail-once]`, `[hold]`) is refused when `CHATBOT_ENV` is not `development`.
- **Limits:** at most `queue.maxPending` waiting messages per conversation (default 10, `429 queue_full`), and at
  most 3 conversations of one owner answered at the same time.

## 5b. Export, deletion and retention (2.3)

Full semantics: [DATA_LIFECYCLE.md](DATA_LIFECYCLE.md). The security-relevant rules:

- **Owner only, existence hidden.** Export and delete need a verified principal and the caller's own conversation.
  Other users, other tenants, unknown ids and already deleted conversations all get the same
  `404 conversation_not_found`, with the same body before and after deletion. Only the owner's own repeat says
  `alreadyDeleted`.
- **Exports reveal nothing the user cannot see now.** Citations to sources the user can no longer open lose their
  excerpts. Exports never contain tokens, keys, storage keys or paths, extracted file text, provider configuration or
  retrieval internals. File contents are never bundled. Recorded actions are marked inert. Exporting does not make
  text eligible as model input again.
- **Downloads are safe to handle.** The file name is generated by the server (date plus 8 hex characters of the id).
  The client accepts only `[A-Za-z0-9._-]` names. Responses are `no-store` and `nosniff`. Size is bounded (`413`).
- **No resurrection.**
  - Deletion is one transaction.
  - Late queue workers fail their fences.
  - Submit/edit lock linked attachments, so a deletion cannot remove a file another conversation is linking at that
    moment.
  - After a restore, the deletion ledger is re-applied.
- **Records without content.** The ledger holds ids, times, the reason and a pseudonymous owner hash.
  `sha256(tenant, project, subject)` is computable by anyone who knows the subject, so treat ledger exports as
  internal. Clean-up failures record only an error code. Logs carry ids and codes, not message text.
- **Retention cannot start by accident.** A policy deletes nothing until an operator activates it with the exact
  dry-run total. A changed policy stops deleting until it is activated again.
- **Development controls are refused in production.** `devLifecycleControls` (simulated clean-up failures,
  back-dating, retention controls from the browser) stops start-up unless `CHATBOT_ENV=development`. Without it, the
  routes do not exist. Back-dating only accepts the caller's own conversation.
- **Not recalled:** text already sent to a model provider, server logs, backups and exported copies (see
  DATA_LIFECYCLE §6). Deletion is not a secure erase of disk blocks or the PostgreSQL WAL.

## 5c. Reading files (2.6)

Details: [FILES.md](FILES.md).

- **Content check:** an upload whose first bytes do not match its claimed type is refused (`415 type_mismatch`) and
  not stored.
- **PDF:**
  - PDF.js runs in a worker thread with eval disabled, a heap limit and a deadline.
  - At most two PDFs are parsed at once.
  - A hostile PDF can fail its own upload but cannot block the server thread.
- **Office files:**
  - The ZIP reader stops at limits on entries and inflated size, which defeats ZIP bombs.
  - Encrypted archives are refused.
  - XML entities and DTDs are never expanded.
- **Nothing in a file is executed,** and file text is never logged.
- **OCR:**
  - It sends images to a URL only when the project configures one.
  - `location` must say whether images leave the machine or network.
- **Knowledge from a file** uses only the caller's own attachment, and the result is private unless shared.

## 5d. Voice (2.9)

- **Identity is checked before the recording is read.** The body is parsed only for this route, as bytes.
- **Content checks:**
  - the container is recognised from the bytes and must match the declared type (WAV, Ogg, WebM, MP4; audio
    only);
  - size, duration, per-user concurrency, rate, project ceiling and daily audio budget are enforced on the server.
- **Services:**
  - the address, model and key stay on the server; keys only as `env:` / `file:`;
  - a remote service needs `allowRemote: true`, and is refused under `providerPolicy.localOnly`;
  - there is no fallback from a local to a remote service.
- **No automatic retry.** A cancelled request is aborted; a request the service already received may still be
  processed there, and this is stated.
- **Audio** stays in memory for one request; it is not written to disk, the database, logs or backups. **Logs** have
  no transcript text, only a character count.
- **Simulated faults** (`voice.transcription.faults`) are refused when `CHATBOT_ENV=production`.
- **Browser:**
  - the microphone is asked for only from a click;
  - one recording at a time;
  - tracks are stopped on stop, cancel, `pagehide`, unmount and account or conversation switches;
  - late transcripts are dropped.
- **Read-aloud** text goes to the browser's speech engine, which may use an online service. Use
  `localVoicesOnly` or `mode: "off"` for strict local-only deployments.

## 6. Development keys

`npm run auth:dev-setup` is the only way to create the review pages' keys. Nothing is generated at startup.

- It writes fictional keys to `.data/dev-auth/` (gitignored) and refuses to run in production.
- `scripts/dev-idp.mjs` (the fictional IdP and host backend) and `scripts/fake-upstream.mjs` run only on loopback,
  refuse production, and never log tokens.
- The review user switcher only asks the dev IdP to sign a token for a fictional user. The API verifies that token
  like any other.

## 7. Not done yet

- **Rate limiting:** the limiter and the JWKS cache are per process. Use a shared limiter when you run several
  instances.
- **Token revocation:** there is no revocation list for user tokens. Keep token lifetimes short, typically
  5–15 minutes.
- **Attachments:**
  - attachments are per user and have no sharing model;
  - there is no antivirus scanning (PDF and Office files are read since 2.6; see section 5c).
- **Data management:**
  - there is no encryption at rest beyond PostgreSQL and the disk;
  - export and deletion work per conversation; there is no single "all of my data" request and no administrator
    deletion yet (see DATA_LIFECYCLE §10).
- **Legacy routes:** the 1.x routes (`/chatbot/talk`) use the same identity rules but are stateless and have no
  document management.
