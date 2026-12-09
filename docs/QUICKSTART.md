# Quickstart: add the chatbot to an application

There is no one-line integration. A working chatbot always needs three things:

1. a **backend** that speaks the v2 protocol (the reference backend below, or your own);
2. **identity**: your application's sign-in issues a short-lived token the backend verifies;
3. a **front end**: React components, the plain-HTML embed, or the headless client.

Every step below is exercised by `npm run external:check`, which installs the packed tarballs into fresh apps
**outside** this repository (see "How this is verified").

## 0. Get the packages

The packages are not published to a registry (see [PUBLISHING.md](PUBLISHING.md)). Build the tarballs from a checkout:

```sh
git clone https://github.com/tripleh-aiteam/chatbot-module.git && cd chatbot-module
npm ci
npm run pack:check            # clean build + npm pack + content checks -> .data/pack/*.tgz
```

You get `triple-h-chatbot-2.4.0.tgz` (browser / React / headless) and `triple-h-chatbot-server-2.4.0.tgz`
(reference backend). Copy them to wherever your application can reach them.

Supported: Node ≥ 20.11 (tested on 24.13), React 18 or 19 (tested on 19), PostgreSQL 16 with pgvector (tested),
current Chrome (tested); other evergreen browsers are expected to work but are not tested yet.

## 1. Backend

### Option A: the reference backend

```sh
mkdir chat-backend && cd chat-backend && npm init -y
npm install /path/to/triple-h-chatbot-server-2.4.0.tgz /path/to/triple-h-chatbot-2.4.0.tgz
cp node_modules/@triple-h/chatbot-server/projects.example.json projects.json
```

Edit `projects.json` (all fields: [INTEGRATION.md](../INTEGRATION.md#1-register-the-project)):

- `id`, `name`, `greeting`: your project;
- `allowedOrigins`: the exact origins of the pages that will show the chat;
- `auth.jwt`: your sign-in's `issuer`, `audience`, `algorithms` and its public key (`"publicKey": "file:keys/idp.public.pem"`)
  or an **https** `jwksUrl`;
- `auth.tenant` and claim names, if your tokens differ from the defaults (`tenant`, `chatbot_projects`, `roles`, `groups`);
- `provider`: `mock` to start, then `ollama` or `openai-compatible` (keys as `"env:NAME"`, never in the file);
- `rag`: `builtin` (documents stored by the backend), `http` (your own search service) or `none`.

Then create a `.env` (or set the variables):

```sh
CHATBOT_ENV=production
DATABASE_URL=postgres://chatbot:secret@127.0.0.1:5432/chatbot
CHATBOT_API_PORT=4311
```

```sh
npx chatbot-server migrate    # PostgreSQL with pgvector; the user needs permission to CREATE EXTENSION vector once
npx chatbot-server start
curl http://127.0.0.1:4311/v1/health
```

`CHATBOT_STORAGE=memory` runs without a database, but loses everything on restart (demos only).

### Option B: an existing compatible backend

Point the front end at any server that implements [PROTOCOL.md](PROTOCOL.md) (`/v1/projects/:id`, conversations,
queue, events). Or keep the reference backend and connect your own search and answer services through the HTTP
adapters: [CONSUMER_CONTRACT.md §3–4](CONSUMER_CONTRACT.md#3-knowledge-search--rag) and
[examples/fastapi-adapter](../examples/fastapi-adapter).

## 2. Identity

Your application already knows who is signed in. Give the chatbot a token for that user:

- sign a short-lived JWT (5–15 minutes) with `iss`, `aud`, `sub`, `exp`, and the claims the project expects:
  `tenant`, `chatbot_projects: ["your-project-id"]`, `roles`;
- expose it to your pages through your own session, for example `GET /my-app/chatbot-token`;
- the backend needs only the **public** key or JWKS.

Never put server keys, service keys or long-lived tokens in a page. A user switcher or a `userId` value is not
identity; only the verified token is.

The external check uses a clearly labelled fictional sign-in service for this:
[examples/consumers/backend/host-idp.mjs](../examples/consumers/backend/host-idp.mjs) (local testing only).

## 3a. React

```sh
npm install /path/to/triple-h-chatbot-2.4.0.tgz      # react and react-dom 18 or 19 are peer dependencies
```

```tsx
import { ChatPanel, ChatWidget } from "@triple-h/chatbot/react";

const getToken = async ({ forceRefresh }: { forceRefresh: boolean }) =>
  (await fetch(`/my-app/chatbot-token${forceRefresh ? "?refresh=1" : ""}`)).text();

<ChatPanel baseUrl="https://chat-api.example.com" projectId="your-project" getToken={getToken}
  theme={{ primaryColor: "#0F766E", radius: 8, fontFamily: "Inter, sans-serif" }}
  onAction={(a) => (a.type === "navigate" && !a.external ? (navigate(a.to), true) : false)}
  commands={{ refresh_dashboard: () => refresh() }} />

<ChatWidget baseUrl="https://chat-api.example.com" projectId="your-project" getToken={getToken} />
```

No stylesheet to import: styles are inline and themeable through `theme`, `style` and `className`.
Working example: [examples/consumers/react-app](../examples/consumers/react-app).

## 3b. Plain HTML (no build tool)

```sh
npm install /path/to/triple-h-chatbot-2.4.0.tgz
cp node_modules/@triple-h/chatbot/dist/embed/chatbot-embed.js public/vendor/
```

```html
<script src="/vendor/chatbot-embed.js"></script>
<script>
  const chat = TripleHChatbot.mount({
    baseUrl: "https://chat-api.example.com",
    projectId: "your-project",
    getToken: async () => (await fetch("/my-app/chatbot-token")).text(),
    mode: "widget",                 // or "panel" with target: "#chat"
    primaryColor: "#7C3AED",
    onAction: (a) => (a.type === "navigate" && !a.external ? (location.hash = a.to, true) : false),
    commands: { refresh_dashboard: () => refresh() },
  });
  // chat.unmount();
</script>
```

The widget renders in a Shadow DOM, so page styles do not leak in. Working example:
[examples/consumers/html-app](../examples/consumers/html-app).

## 3c. Headless (Node ≥ 20.11 or any browser code)

```sh
npm install /path/to/triple-h-chatbot-2.4.0.tgz      # React is not needed
```

```js
import { ChatClient, ChatbotError, newId } from "@triple-h/chatbot/client";

const client = new ChatClient({ baseUrl: "https://chat-api.example.com", projectId: "your-project", getToken });
const { id } = await client.createConversation("Support", newId());
await client.submit(id, { clientSubmissionId: newId(), message: "Hello" }); // queued on the server
const watcher = client.watch(id, { onEvent: (e) => console.log(e.event) });   // live view; closing it stops nothing
await client.stopQueue(id);    // Stop: cancels the running answer and pauses
await client.resumeQueue(id);  // explicit Resume
const file = await client.exportConversation(id, "markdown");   // { filename, contentType, text }; "json" for the full record
await client.deleteConversation(id);   // owner only; watchers get `conversation.deleted`; repeat → alreadyDeleted
```

Errors are `ChatbotError` with `status` and `code`; `authRequired` means "sign in again" (nothing is retried for you).
Working example with checks: [examples/consumers/headless/index.mjs](../examples/consumers/headless/index.mjs).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `chatbot-server` refuses to start: "Authentication is not configured safely" | The message lists each problem: demo identity or `devOnly` keys in production, `jwksUrl` without https, a missing key file. |
| `Could not read the projects file ./projects.json` | Run from the folder that holds it, or set `CHATBOT_PROJECTS_FILE` / `CHATBOT_BASE_DIR`. |
| `migrate`: `extension "vector" is not available` | Use a PostgreSQL image with pgvector (`pgvector/pgvector:pg16`) or install the extension. |
| Browser: CORS error | Add the page's exact origin (scheme, host, port) to the project's `allowedOrigins`. |
| 401 / "Reconnect" in the panel | The token is missing, expired, has the wrong `iss`/`aud`, or the key does not match. |
| 403 `not_a_member` | The token's `chatbot_projects` claim does not include the project id. |
| Two copies of React / "Invalid hook call" | Do not bundle React twice: the package lists react as a peer; check `npm ls react`. |
| `DELETE`/export returns 404 for a conversation you can see elsewhere | It belongs to another user or tenant, or it was already deleted (also by retention). Both answers are identical on purpose. |
| Retention deletes nothing | Expected until `chatbot-server retention activate --project <id> --confirm <total>`; after editing the policy, plan and activate again (`policy_changed`). |
| Plain HTML: `TripleHChatbot is undefined` | The script tag must load `chatbot-embed.js` before your `mount` call (or use `defer` on both). |

## How this is verified

`npm run external:check` (needs Docker's PostgreSQL from `npm run db:up` and Chrome):

1. clean-builds and packs both packages and inspects the tarballs (`npm run pack:check`);
2. copies [examples/consumers](../examples/consumers) to a temporary folder **outside** the repository and installs
   only the tarballs plus ordinary registry packages; it fails if a package is a symlink, resolves outside the app, is
   not from a tarball, or if React is installed twice;
3. creates an isolated database, runs `chatbot-server migrate`, starts the installed backend in production mode with
   the fictional sign-in, builds the React app (TypeScript strict, `skipLibCheck: false`), and type-checks the
   headless app with NodeNext resolution;
4. runs the headless checks (including export and delete) and the browser checks ([e2e-external](../e2e-external)),
   including Export and Delete in the React 18 and React 19 apps.

`npm run external:serve` starts the installed apps again for manual review.
