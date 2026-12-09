# @triple-h/chatbot

The browser-safe part of the Triple H chatbot: a headless client, the v2 wire protocol, React components and a
universal `<script>` embed. It contains no server code, credentials or server-only dependencies.

It needs a backend that speaks the v2 protocol: the reference backend `@triple-h/chatbot-server`, or your own
implementation of [docs/PROTOCOL.md](https://github.com/tripleh-aiteam/chatbot-module/blob/main/docs/PROTOCOL.md).
Step-by-step setup: [docs/QUICKSTART.md](https://github.com/tripleh-aiteam/chatbot-module/blob/main/docs/QUICKSTART.md).

## Install

Not published to a registry yet. Install the packed tarball (from `npm run pack:check` in the repository):

```sh
npm install ./triple-h-chatbot-2.5.0.tgz
```

## Entry points

| Import | What | Needs React |
|---|---|---|
| `@triple-h/chatbot/react` | `ChatPanel`, `ChatWidget`, `useChat` | yes (peer: react and react-dom 18 or 19) |
| `@triple-h/chatbot/client` | `ChatClient`, `ChatbotError`, `applyToken`, `newId` (browsers and Node ≥ 20.11) | no |
| `@triple-h/chatbot/protocol` | wire types, SSE parser, `sanitizeAction` | no |
| `@triple-h/chatbot/embed.js` | file `dist/embed/chatbot-embed.js`: one script, React bundled, Shadow DOM | no |
| `@triple-h/chatbot` | everything above plus the legacy 1.x overlay | yes |

Styles are inline (no CSS file to import). The embed renders inside a Shadow DOM.

## React

```tsx
import { ChatPanel } from "@triple-h/chatbot/react";

<ChatPanel
  baseUrl="https://chat-api.example.com"
  projectId="example-app"
  getToken={async ({ forceRefresh }) => fetchTokenFromYourSignIn(forceRefresh)}
  theme={{ primaryColor: "#0F766E", radius: 8, fontFamily: "Inter, sans-serif" }}
  onAction={(a) => (a.type === "navigate" && !a.external ? (router.push(a.to), true) : false)}
  commands={{ refresh_dashboard: () => refresh() }}
/>;
```

## Plain HTML

```html
<script src="/vendor/chatbot-embed.js"></script>
<script>
  TripleHChatbot.mount({
    baseUrl: "https://chat-api.example.com",
    projectId: "example-app",
    getToken: async () => (await fetch("/my-app/chatbot-token")).text(),
  });
</script>
```

Copy the file from `node_modules/@triple-h/chatbot/dist/embed/chatbot-embed.js` (or resolve
`@triple-h/chatbot/embed.js`) into your static files.

## Headless (Node or browser)

```js
import { ChatClient, newId } from "@triple-h/chatbot/client";

const client = new ChatClient({ baseUrl, projectId: "example-app", getToken });
const { id } = await client.createConversation("Support", newId());
await client.submit(id, { clientSubmissionId: newId(), message: "Hello" });
```

## Authentication

Verified projects need `getToken`: a short-lived JWT from **your** application's sign-in that the backend is configured
to verify. The package never creates identities. A `userId` without `getToken` only works for development-only demo
projects.

## Licence

`UNLICENSED` (private). Not for publication until the owner decides on a licence and registry.
