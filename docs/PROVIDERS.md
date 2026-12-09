# Model providers, fallback, deadlines and budgets (2.7)

This page explains how the server chooses a model, what happens when that model fails, and how token use is counted
and limited. The code is in `packages/server/src/providers/` (`chain.ts`, `anthropic.ts`, `gemini.ts`) and
`chat-service.ts`.

## 1. Verification status

Each provider kind is labelled by how far it has actually been checked. A label is never raised because an adapter
merely exists.

| Kind | What it talks to | Status |
|---|---|---|
| `mock` | nothing (built-in fictional replies) | Verified [mock/adapter] |
| `ollama` | an Ollama server (local by default) | Verified [real local] (`npm run test:live`, 9 Dec 2026): gemma3:4b as a fallback behind a main model that refused connections, answer recorded as a fallback, Ollama's own token counts stored; qwen3.5 and gemma3:4b as the main model |
| `openai-compatible` | any server with `/v1/chat/completions` (vLLM, llama.cpp, LM Studio, a cloud service) | Verified [mock/adapter]; earlier releases ran it against local servers. **No cloud service checked.** |
| `anthropic` | the Anthropic Messages API (native) | Verified [mock/adapter] only: a fake server in tests and in the review page. **Not checked against the real service.** |
| `gemini` | the Google Gemini API (`streamGenerateContent`) | Verified [mock/adapter] only: a fake server in tests. **Not checked against the real service.** |
| `http` | the project's own backend (TalkResponse contract) | Verified [mock/adapter] (2.0+) |

Real cloud calls need two things that do not exist for this repository yet: a key and permission to spend money. Until
both exist, the cloud adapters stay at [mock/adapter]. To check one later, put the key in the server environment, set
`"apiKey": "env:NAME"` in a test project, and send one fictional question. Record the result here.

## 2. Configuration

```jsonc
{
  "provider": { "kind": "ollama", "model": "qwen3.5", "contextWindow": 32768, "maxOutputTokens": 1024,
                "timeouts": { "firstTokenMs": 120000, "idleMs": 60000 } },
  "fallbacks": [
    { "kind": "ollama", "model": "gemma3:4b", "baseUrl": "http://gpu-2.internal:11434", "location": "local" },
    { "kind": "anthropic", "model": "<model id>", "apiKey": "env:ANTHROPIC_API_KEY" },
    { "kind": "gemini", "model": "<model id>", "apiKey": "env:GEMINI_API_KEY" }
  ],
  "providerPolicy": { "localOnly": false, "retries": 0, "remoteFallbackWithContext": false,
                      "cooldown": { "failures": 3, "ms": 30000 } },
  "budget": { "dailyTokensPerUser": 200000, "dailyTokensPerProject": 5000000 }
}
```

### Fields on every provider and fallback

- **`location`: `"local"` or `"remote"`.** This says where prompts go.
  - Defaults: `mock` and `ollama` are local. `openai-compatible` and `http` are remote.
  - `anthropic` and `gemini` are always remote. They cannot be set to local.
  - Mark an OpenAI-compatible server on your own machines `"location": "local"` yourself.
- **`contextWindow`:** the model's context size in tokens. When set, the provider is skipped for a prompt that would
  not fit, counting the prompt plus `maxOutputTokens`.
- **`maxOutputTokens`:** the most tokens an answer may use. It is passed to each adapter in its own form:
  - Ollama: `num_predict`.
  - OpenAI-compatible: `max_tokens`.
  - Anthropic: `max_tokens` (required by that API; default 1024).
  - Gemini: `generationConfig.maxOutputTokens`.
  - **Thinking models need room.** A model that thinks before answering (for example qwen3.5 in Ollama) counts
    its thinking against this limit. With `maxOutputTokens: 64`, qwen3.5 spent all 64 tokens thinking and returned
    no visible text (`done_reason: length`). Give such models several hundred tokens or more, or turn thinking off
    in the model's options.
- **`timeouts.firstTokenMs`** (default 120000) and **`timeouts.idleMs`** (default 60000): see section 4.

### Keys and addresses

- **Keys** are never written in the projects file. Use `"env:NAME"` or `"file:PATH"`; a plain key is refused at load.
- **Base URLs** may also be `"env:NAME"`, resolved once at load. A reference that is not set is an error.

### Limits on fallbacks

- At most 4 fallbacks.
- An `http` backend cannot be a fallback: it is the project's own application, not a model.
- Development fault injection (`mock` with `faults`) is refused in production, in fallbacks too.

### `providerPolicy.localOnly`

The project refuses to load if the provider or any fallback is remote. Use it for projects whose data must never
leave your machines.

## 3. Fallback rules

The provider and its fallbacks form a chain, tried in order.

1. **Fallback happens only before the first piece of text.** When a model fails after it has started answering, the
   answer ends with an error, as before 2.7. The answer is never stitched together from two models.
2. **Retries on the same provider: none by default** (`retries: 0`), so nothing is repeated on its own.
   - Set `retries` (0 to 3) to retry errors marked retryable: connection failures, timeouts, 5xx, 429, "overloaded".
   - Waits between retries are 250 ms, then 500 ms, then 1 s.
   - A refused request (for example 400 or 401) is not retried. The next provider is tried instead.
3. **Cooldown.** After `cooldown.failures` failures in a row (default 3), a provider is skipped for `cooldown.ms`
   (default 30 s), but only while another provider is available.
   - A provider on its own is always tried.
   - One success clears its count.
   - The count is kept per server process, like the rate limit.
4. **Knowledge and attachments stay off remote fallbacks.** A remote fallback is skipped when the question carries
   retrieved knowledge or an attachment's text.
   - The project's own primary provider is its choice and is used as configured.
   - Set `remoteFallbackWithContext: true` to allow it. Do this only when the data may go to that service.
5. **Cancelling stops everything.** No retry and no fallback.
6. **When nothing can answer,** the last error is reported. If every provider was skipped, the error is
   `no_eligible_provider`.

The answer records which model answered (see section 6). The chat panel shows "Answered by a backup model" when a
fallback answered. The server log notes every fallback and skip, with no prompt text.

## 4. Deadlines

- **`firstTokenMs`:** how long to wait for the first piece of text. When it passes, the call is aborted and treated as a
  retryable failure (`upstream_first_token_timeout`), so a fallback can still answer.
- **`idleMs`:** the longest pause allowed between pieces once text has started. When it passes, the answer ends with
  `upstream_idle_timeout`, keeping the text already shown.

The adapters' own connection timeouts still apply underneath.

## 5. Budgets and usage

Every answer adds its tokens to `usage_daily` (migration `009_providers_usage.sql`). Each row is one tenant, project,
user, UTC day, provider and model.

- **Where the counts come from.** Token counts are the provider's own numbers when it reports them. Otherwise the
  server estimates them: about 4 characters per token, or 1 token per CJK character. Estimated requests are counted
  separately (`estimated_requests`).
- **When the budget is checked.** Before the model is called, and only when the project sets `budget`. One call can
  still go past the limit; the next one is refused.
  - `dailyTokensPerUser`: input plus output tokens per user per UTC day (from 1000).
  - `dailyTokensPerProject`: the same for the whole project (tenant).
- **What a refusal looks like.** `429 budget_exceeded`, not retryable, with a message saying it resets at midnight UTC.
  - Queued chat: the turn fails with that error.
  - Stateless chat: the request is refused.
  - The model is not called.
- **What a user can see.** `GET /v1/projects/:id/me/usage` returns the caller's own counts for today and the budget
  left. `ChatClient.myUsage()` calls it. Nobody can read another user's numbers through the API.
- **Where it can fail.** If counting fails (for example the database is briefly unavailable), the answer is not
  affected and a warning is logged.

## 6. Answered-by record

- **What is stored.** `Message.answeredBy = { provider, model?, fallback }` is set on assistant messages answered
  through 2.7 and later (column `messages.answered_by`).
- **Older messages** do not have it.
- **What is never stored:** prompts, keys or the skipped providers' errors.

## 7. Tests

- **`packages/server/test/providers.test.ts`:**
  - chain rules (fallback before text only, retries, cooldown and recovery, remote-with-context skip, context window,
    both deadlines, cancel);
  - configuration refusals (literal keys, local cloud, `localOnly`, limits);
  - Anthropic and Gemini against fake servers (request shape, headers, stream parsing, cut-off answers, errors);
  - through the API with memory and PostgreSQL: fallback recorded on the message, usage per user, the budget refusal
    (429), estimates, totals.
- **`ChatPanel.test.tsx`:** the backup-model note.
- **`client.test.ts`:** `myUsage()`.
- **Local review `#providers`** (projects `review-providers` and `review-budget`): a real connection failure on the
  main model, a FAKE cloud fallback on the fake upstream, the local-knowledge rule, usage and the budget refusal.
- **`npm run test:live`:** a dead main model with a real local Ollama model as the fallback.
