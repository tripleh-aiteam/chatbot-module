# Migrating from 1.x to 2.0

2.0.0 is a major version. Most 1.x hosts need only the first two steps.

## 1. The package moved

| 1.x | 2.0 |
|---|---|
| repository root is the package | `packages/chatbot/` is the package (the root is now an npm workspace) |
| `dist/` committed to git | `dist/` is built (`npm run build -w @triple-h/chatbot`) and ignored by git |
| `"@triple-h/chatbot": "file:../chatbot-module"` | `"@triple-h/chatbot": "file:../chatbot-module/packages/chatbot"`, or install a tarball from `npm pack -w @triple-h/chatbot` |

The package name stays `@triple-h/chatbot`.

## 2. The `script` action was removed (breaking)

- 1.x let a backend send `{ type: "script", code }`, which `ChatbotOverlay` ran in the browser through
  `new Function` after asking for confirmation. Running generated code in the host page is not safe, so 2.0
  removes it:
  - the `script` variant is gone from `ActionDefinition`;
  - `ChatbotOverlay` ignores a `script` action and logs a warning;
  - the v2 protocol drops it in `sanitizeAction`.
- **What to do:** replace each script with a named command that the host already implements, and send
  `{ "type": "ui_command", "command": "export_report" }` (v2) or a `command` action (1.x overlay). The host registers
  the handler in `commands`.

## 3. Nothing else in the 1.x surface changed

The following keep their 1.x behaviour:
- `ChatbotOverlay`, `AgentConfig` and the other 1.x types;
- `ask`, `askStreaming`, `transcribe` and the `/chatbot/*` backend contract.

They are exported from the root (`@triple-h/chatbot`) as before.

## 4. Optional: move to the v2 platform

| From | To |
|---|---|
| `ChatbotOverlay` + a per-project `/chatbot/talk` backend | `ChatWidget` / `ChatPanel` from `@triple-h/chatbot/react` + the reference server |
| hand-written fetch to `/chatbot/talk` | `ChatClient` from `@triple-h/chatbot/client` |
| a copy of the chatbot inside each app | a `projects.json` entry per app |

A project can switch the UI first and keep its backend: register it with
`"provider": { "kind": "http", "format": "legacy-talk", "url": "…/chatbot/talk" }`. See [INTEGRATION.md](INTEGRATION.md).

Features not carried into v2 yet: voice input/output (`transcribe`, `speakReplies`), proactive messages and
perception hooks. They remain available through `ChatbotOverlay`.
