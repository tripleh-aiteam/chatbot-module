# Application pages and actions (2.8)

A project can tell the chatbot about its own application: the **pages** a user can open and the **tools** the
chatbot may offer. The model never acts on its own. It can only **ask** for an action. The server turns that
request into a button, and only if this user is allowed to use it. The user clicks the button, and every click is
checked again.

Projects without an `app` block behave as in 2.7.

## 1. Declaring the application

```jsonc
"app": {
  "menu": [
    { "id": "reports", "label": { "en": "Reports", "ko": "보고서" }, "path": "/reports", "description": "Monthly reports." },
    { "id": "admin", "label": "Administration", "path": "/admin", "roles": ["admin"] }
  ],
  "tools": [
    {
      "name": "create_ticket",
      "label": { "en": "Create a ticket", "ko": "티켓 만들기" },
      "description": "Create a support ticket.",
      "params": {
        "title": { "type": "string", "required": true, "maxLength": 120 },
        "priority": { "type": "string", "enum": ["low", "normal", "high"] }
      },
      "run": "server",
      "server": {
        "url": "env:DESK_TOOLS_URL",
        "identity": { "mode": "signed-assertion", "audience": "desk-tools", "alg": "ES256", "signingKey": "file:/run/secrets/assert.pem" },
        "timeoutMs": 10000
      }
    },
    { "name": "export_report", "label": "Export the report", "description": "Export the open report.", "run": "client", "roles": ["admin"] }
  ]
}
```

| Field | Rules |
|---|---|
| `menu[].id` | Unique. The model chooses pages by id. |
| `menu[].path` | An **internal** path that starts with `/`. Full URLs and `//host` are refused when the project loads. |
| `menu[].roles`, `tools[].roles` | Optional. If set, the user needs at least one of these roles (from the verified token). |
| `tools[].name` | Unique, lower case. `open_page` is reserved. |
| `tools[].params` | At most 10. Types: `string`, `number`, `integer`, `boolean`. Options: `required`, `enum`, `maxLength` (default 200, at most 2000), `minimum`, `maximum`, `description`. **Unknown parameters are refused.** |
| `tools[].run` | `client`: the page that hosts the panel handles it (`onAction`, `commands`). `server`: the chatbot server calls `server.url`. |
| `tools[].confirm` | Ask the user first, showing the exact values. Default **true** for server tools and false for client tools. |
| `server.identity` | **Must** be `signed-assertion`. The endpoint learns who the user is from a short-lived signed token. It never trusts the chatbot blindly. |
| `server.timeoutMs` | 500 to 60000. Default 10000. |

There are no scripts, no generated code and no project-specific rules in the shared code. A project declares data,
and its own endpoint does the work.

## 2. What the model sees

- **Tools:** `open_page`, with an `enum` of the page ids this user may open, plus the tools this user may use. A
  user who is not an administrator is never told that an admin page or tool exists.
- **A short block in the system prompt** that lists the same pages and tools, plus the page the user is on
  (`context.path` and `context.title`, if the host sends them).
- Adapters that pass tools: `openai-compatible`, `ollama`, `anthropic` and `gemini` (since 2.8.1), and `mock` for
  tests.
  - Each uses its provider's own format: Anthropic `tools[].input_schema`, with the arguments streamed as
    `input_json_delta` pieces; Gemini `functionDeclarations[].parametersJsonSchema`, with `functionCall` parts.
  - Arguments that are not a JSON object are dropped. Every request is then checked like any other.
  - Anthropic and Gemini were checked against fake servers only, with no real call.
- **A model that cannot call tools.** Mark the provider entry `"tools": false` (an `http` provider never gets
  tools).
  - That model is given no tools, and the prompt tells it to point the user to the page or tool instead.
  - `GET …/app` returns `toolCalling: "all" | "some" | "none"`, so a host can show that tools may be unavailable.
- **Budget (2.8.1).** The tool schemas and the application block count in the context budget, and per fallback in
  its context-window check.

## 3. From the model's request to a button

Every request from the model goes through the same checks as the 2.x `navigate` and `ui_command` actions.

1. **Sanitize:** shape, length and an internal path.
2. **Authorize for this user:**
   - a page must be in the visible menu;
   - a tool must be visible, and its parameters must pass the type, enum and range checks;
   - unknown parameters are refused.
3. The button carries the checked values, the label, `run` and `confirm`.

A refused request is dropped silently. The answer text is still shown. The server logs only the reason, never
the values.

When a project declares `app`, a `navigate` to an outside address is refused. Projects without `app` keep the 2.x
rules.

## 4. When the user clicks

1. **Check again** with `POST …/messages/:mid/actions/:index/check`. The check uses the user's roles and the
   project's configuration **now**, not when the answer was written. A role removed since then gives
   `403 action_not_allowed`, and the button says so.
2. **Confirm.** If `confirm` is set, a dialog lists the action and **every value exactly**. Cancel runs nothing.
3. **Run.**
   - A page or a client tool is handled by the host page.
   - A server tool is run with `POST …/actions/:index/run` and the body `{ "confirmed": true }`.
     - Without it the answer is `409 confirmation_required`.

## 5. Server tools run at most once

- The run is claimed in the database first: table `action_runs`, key (message, action index).
  - A second click, a second tab or a repeated request gets the **first** outcome with `alreadyRun: true`. Nothing
    runs again.
- **The request to the project's endpoint:**
  - `POST server.url`
  - Header `Idempotency-Key: <messageId>:<actionIndex>`. The key is the same every time for this action, so the
    endpoint can also refuse duplicates.
  - Header `Authorization: Bearer <signed assertion>`, purpose `tool`, for the user who clicked (the same format as
    the knowledge adapter's assertion: [SECURITY.md §4](SECURITY.md#4-upstream-delegation-contract-http-rag-and-http-provider)).
  - Body `{ "tool", "params", "projectId", "conversationId", "messageId", "actionIndex" }`.
- **The answer:** `2xx` with `{ "message": "…" }` (at most 2000 characters, shown as plain text, never as HTML).
- **Outcomes:**

  | What happened | Result |
  |---|---|
  | `2xx` | `done` |
  | `401` or `403` from the endpoint | `failed` with `tool_refused`. **The application keeps its own permissions.** |
  | Another status | `failed` with `tool_failed_<status>` |
  | Timeout | `failed` with `tool_outcome_unknown`. The tool may or may not have run, so the user is told to check in the application. **It is never re-run.** |
  | The endpoint cannot be reached | `failed` with `tool_unreachable` |

- A failed run is final. To try again, the user asks again and gets a new button.

## 6. Data and privacy

- `action_runs` stores who ran the action, its status, the endpoint's short message, an error code, and the times.
  It does **not** store the parameters: they are already in the stored answer.
- Rows are deleted with their message, through conversation deletion and retention.
- **Conversation export (2.8.1)** includes each proposal and its outcome as an inert record: `done`, `failed`, or
  `unknown` while a run never finished. It includes no parameters beyond the stored answer, and never who ran it.
- The parameters do go to the project's own endpoint. Only declare tools whose endpoint may receive them.

## 7. API summary

| Route | Purpose |
|---|---|
| `GET /v1/projects/:projectId/app?lang=en\|ko` | The pages and tools **this user** may use (`AppInfo`) |
| `POST …/conversations/:cid/messages/:mid/actions/:index/check` | Check an offered action again → `ActionCheck` |
| `POST …/conversations/:cid/messages/:mid/actions/:index/run` | Run a server tool once → `ActionRunResult` |

Errors:
- `404 conversation_not_found`, `message_not_found` or `action_not_found`. Someone else's conversation is
  `conversation_not_found`.
- `403 action_not_allowed`.
- `400 invalid_action` or `not_a_server_tool`.
- `409 confirmation_required`.

`ChatClient`: `appInfo(lang)`, `checkAction(cid, mid, index, lang)`, `runAction(cid, mid, index, { confirmed })`.

## 8. Known limits

- The application block and the tool schemas are counted in the context budget, as estimates.
- Tools need a model that supports tool calling. Small local models may choose wrongly or not at all. Every request
  is still checked, so a wrong choice can at worst offer an allowed button the user did not want.
- **Tested with:** fake endpoints, the mock model, and one real local model (`qwen3.5`, via
  `LIVE_TOOL_MODEL`).
  - **No cloud model was checked**: no keys and no spending approval.
  - **No real application was connected.**
- A panel from 2.7 or earlier, used with a 2.8 server, shows buttons for pages but cannot run server tools.
