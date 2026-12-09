# Next stage: gap analysis, plan and progress

This file is the resume point for the work on branch `feat/chatbot-next-stage`. Read it first; update it after every
stage.

## Baseline (preserved)

| | |
|---|---|
| Branch | `feat/authenticated-rag-permissions` (kept unchanged from here on) |
| Commit | `c1ae04e` (code identical to `f7fe53f`, plus `docs/WORK_SUMMARY.md`) |
| Version | 2.3.0 (baseline); this branch is at 2.7.0 |
| Pull request | https://github.com/tripleh-aiteam/chatbot-module/pull/1 (draft, into `v2-platform`) |
| Next-stage branch | `feat/chatbot-next-stage`, created from `c1ae04e`; its draft PR targets `feat/authenticated-rag-permissions` |

## Status of every requirement (inspected in code on 9 Dec 2026)

Status: **Verified** (a test or check proves it) · **Partial** (works with a stated gap) · **Missing** · **Optional**.
Test kinds are never merged: [mock/adapter], [real local model], [real cloud], [external consumer].

### A. Chat UI

| Requirement | Status before this stage | Evidence / gap |
|---|---|---|
| Safe Markdown, tables, code blocks | Missing | Answers are plain text (`whiteSpace: pre-wrap`) |
| Copy answer / copy code with feedback | Missing | — |
| Edit a sent message without rewriting history | Missing | Only waiting (queued) messages can be edited |
| Deliberate regenerate / retry | Partial | Retry/Skip for failed or interrupted answers only |
| Conversation list, search, rename | Partial | Server lists conversations; no UI, no search, no rename |
| Full-page, sidebar, inline, floating layouts | Partial | Inline panel and floating widget only |
| Responsive desktop/mobile | Partial | Widget uses `min()` sizing; no mobile full-screen |
| Light/dark themes, scoped tokens, branding | Partial | `primaryColor`, `radius`, `fontFamily`; colours hard-coded |
| Replaceable UI components | Missing | `headerExtra` only |
| Keyboard, visible focus, reduced motion, Korean IME | Partial | IME-safe Enter in the composer; no focus styles; no reduced-motion rules |
| English/Korean strings | Verified | All existing strings in en/ko |
| External images blocked; no generated HTML/JS | Verified | Text rendering only; `script` action removed in 2.0 |

### B. RAG evidence and evaluation

| Requirement | Status | Evidence / gap |
|---|---|---|
| Permission filter before ranking, revocation, provenance | Verified [mock/adapter] | `permissions.test.ts`, `history.test.ts` |
| Full evidence for the model separate from previews | Partial | Chunk text goes to the model; previews are the same chunk text |
| Model-aware token budgeting (context + answer) | Missing | `topK` and history count only |
| Citation-number validation | Missing | Numbers in the answer are not checked against the sources |
| Source locations (page/section) | Missing | Title and URL only |
| Follow-up retrieval | Partial | The query is the latest message only |
| Missing / conflicting evidence behaviour | Missing | No explicit instruction or detection |
| Current-version handling | Partial | Re-upload replaces a document's chunks; no version field |
| Safe (re)indexing, per-record failure isolation | Partial | Single-document upsert; no batch reindex |
| Evaluation set (dev + held-out, en/ko, …) and metrics | Missing | — |

### C. Files

| Requirement | Status | Evidence / gap |
|---|---|---|
| Text, Markdown, CSV, JSON, HTML | Verified [mock/adapter] | `extractText` |
| PDF, DOCX, spreadsheets | Verified [mock/adapter] (2.6.0) | Stored, not read before 2.6 |
| Image OCR | Partial (2.6.0) | Hook only, tested with a fake local service |
| Page/section metadata, processing states, truncation warnings | Verified [mock/adapter] (2.6.0) | Silent cut at 20,000 characters before 2.6 |
| MIME/content validation, limits | Verified [mock/adapter] (2.6.0) | Content not sniffed before 2.6 |
| Temporary vs persistent sources | Partial | Attachments vs documents exist; no expiry for attachments' extracted text beyond 2.3 retention |

### D. Providers

| Requirement | Status | Evidence / gap |
|---|---|---|
| Ollama | Verified [real local model] | `npm run test:live` |
| OpenAI | Partial [mock/adapter] | `openai-compatible` against a fake gateway; never a real cloud call |
| Anthropic, Gemini native | Partial [mock/adapter] (2.7.0) | Native adapters tested against fake servers only; no key or spending approval for a real call |
| Capability-aware selection, fallback chains, cooldown, budgets, usage | Verified [mock/adapter] + [real local model] (2.7.0) | Chain with context-window and local-data eligibility, opt-in retries, cooldown, deadlines, daily token budgets, usage; real fallback to Ollama tested. Gaps: cost (money) budgets, cooldown per process |

### E. Application awareness and actions

| Requirement | Status | Evidence / gap |
|---|---|---|
| Navigation and UI commands, run only on click | Verified [external consumer] | `sanitizeAction`, `onAction`, `commands` |
| Menu registry, current-page context | Verified [mock/adapter] (2.8.0, budget 2.8.1) | `app.menu`, role-filtered; `context.path`/`title` in the prompt's application block, counted in the context budget with the tool schemas |
| Validated structured-data tools, permission checks, exact-parameter confirmation | Verified [mock/adapter] + [real local model] (2.8.0) | `app.tools` with typed parameters, unknown ones refused; confirmation dialog with every value; server tools run once with a signed assertion, against the FAKE application only. anthropic/gemini pass tools since 2.8.1 [adapter-tested]. Gap: no real application connected |
| Re-check permission on click (restored answers too) | Verified [mock/adapter] (2.8.0) | `POST …/actions/:index/check` with the current roles, owner only |

### F. Voice (v2)

| Requirement | Status | Evidence / gap |
|---|---|---|
| Recording, transcription, editable transcript, playback, Stop speaking | Verified [mock service] + [simulated browser device] + [real fixtures] (2.9.0) | See Stage F results. Gaps: real recognition, real microphone, Firefox/Safari recording, cloud transcription not checked |

### G. Operations

| Requirement | Status | Evidence / gap |
|---|---|---|
| Shared rate limit across processes | Missing | In-process limiter |
| Cross-process answer updates | Partial | Other processes see text through ~1.5 s polling |
| Health / metrics | Partial | `/v1/health`, logs; no metrics |
| Backup (DB + files), isolated restore, ledger re-apply | Partial | Ledger re-apply tested at DB level; no `pg_dump` + files test |
| User-level export/delete | Missing | Per conversation only |
| Server container image | Missing | — |
| Dev runner notices API crash | Missing | `tsx watch` crash is not reported |

## Plan (in order)

1. **Stage A: chat UI.**
   - Safe Markdown renderer (no HTML, images blocked by default), code blocks, tables.
   - Copy answer and copy code with feedback.
   - Branch-on-edit and regenerate-as-branch (server endpoint plus client).
   - Conversation list with search and rename.
   - Layouts (inline, full page, sidebar, floating) and responsive behaviour.
   - Theme tokens (light/dark/auto) and replaceable components.
   - Accessibility and IME handling, en/ko strings.
   - Review sections `#messages` and `#layouts`.
2. **Stage B: RAG.**
   - Token budget, citation validation, locations, follow-up query, missing/conflict instructions.
   - Evaluation set and runner, with separate retrieval and answer metrics.
3. **Stage C: files.** PDF/DOCX/XLSX/CSV extraction with states, limits and warnings; optional OCR hook.
4. **Stage D: providers.** Native OpenAI/Anthropic/Gemini adapters, capability model, fallback chain, cooldown,
   budgets and usage.
5. **Stage E: actions.** Menu registry, page context, server tools with validation, permission checks and
   confirmation.
6. **Stage F: voice.** Recording, pluggable transcription, editable transcript, speech playback.
7. **Stage G: operations.** Shared rate limit, metrics, backup/restore test, user-level data requests, container,
   dev-runner crash detection.

## Decisions taken in this stage

- **Editing a sent message creates a new conversation branch.**
  - The new conversation gets copies of every message before the edited one, then the edited text is sent there.
  - The original conversation is never changed.
  - If the original still has waiting messages, the user must choose to keep them (they keep running in the
    original) or cancel them. Nothing moves silently.
- **Regenerate also branches:** the same question is sent again in a new branch, so the earlier answer stays.

## Progress

| Stage | Status | Version | Commit |
|---|---|---|---|
| A: chat UI | done | 2.4.0 | see `git log --oneline` on this branch ("Stage A") |
| B: RAG evidence and evaluation | done | 2.5.0 | see `git log --oneline` ("Stage B") |
| C: files | done | 2.6.0 | see `git log --oneline` ("Stage C") |
| D: providers | done | 2.7.0 | see `git log --oneline` ("Stage D") |
| E: application awareness and actions | done | 2.8.0 | see `git log --oneline` ("Stage E") |
| F: voice (and Stage E fixes, 2.8.1) | done | 2.9.0 | see `git log --oneline` ("Stage F") |

### Stage A results (9 Dec 2026)

What was built: safe Markdown and code blocks, copy, edit and regenerate as branches (new conversation; the original
never changes), conversation list with search and rename, inline / full-page / sidebar / floating layouts, light /
dark / auto themes as scoped tokens, replaceable components, focus and reduced-motion styles, en/ko strings.
Checklist rows 92–100.

Checks run on the branch (all [mock/adapter]: mock model, fictional users; no real model or cloud call):

| Check | Result |
|---|---|
| typecheck (all workspaces) | passed |
| unit + integration, memory mode | 186 passed, 18 skipped (opt-in live and PostgreSQL-only tests) |
| unit + integration, PostgreSQL | 197 passed, 6 skipped |
| build | passed |
| e2e, memory storage | 21 passed (includes the new `#messages` and `#layouts` review sections) |
| e2e, PostgreSQL storage | 21 passed |
| pack:check | passed (2.4.0 tarballs, both `private: true`) |
| external:check (fictional apps installing the tarballs) | headless 23/23, browser 12/12 (React 18, React 19, plain HTML). These apps do not yet exercise the new 2.4 controls, so rows 92–100 are not labelled [external consumer] |

Notes for whoever resumes:
- The first PostgreSQL run had 1 unit and 2 e2e failures:
  - The unit failure was a real test problem. A migration test read old-schema records through the current store.
    It now migrates fully before doing that, and every assertion is kept.
  - The e2e failures came from the local dev stack (`npm run dev`), which was running on the same database. Its
    queue worker claimed the test's items. **Stop `npm run dev` before running `npm run verify`.**
- The baseline (2.3.0) totals were not kept in this file; they are in docs/WORK_SUMMARY.md §9.

### Stage B results (9 Dec 2026)

What was built (details in [RAG.md](RAG.md); checklist rows 101–110):
- Full passages for the model, with section, page and effective date; short previews for people.
- A model-aware context budget.
- A citation check in the protocol, the panel and the server log.
- Follow-up retrieval.
- Explicit "nothing found" and "sources disagree" instructions.
- Stop words ignored in keyword search.
- `chatbot-server reindex`.
- An evaluation set: 20 dev and 16 held-out questions, en/ko, with a runner (`npm run eval:rag`) and a regression test.
- The review section `#rag`.

Evaluation (top-1 retrieval, no permission leaks in any run):

| Embedder | dev hit@1 | held-out hit@1 | Kind |
|---|---|---|---|
| mock | 15/16 | 11/12 | [mock/adapter] |
| bge-m3 (Ollama) | 15/16 | 12/12 | [real local model] |
| snowflake-arctic-embed2 (Ollama) | 15/16 | — | [real local model] |

Answers [real local model] (`qwen3.5` with bge-m3, top-k 3, `num_ctx` 4096): expected fact 15/16 dev and 9/12
held-out; "could not find" 3/4 and 4/4; no answer cited a number it was not given. Every miss happened after the right
passage was retrieved. Details are in RAG.md §7.

Findings worth knowing when resuming:
- Ollama's bge-m3 returns HTTP 500 ("NaN") for one fictional passage, every time. The module fails that ingest
  closed. The evaluation reports the document as not ingested.
- Ollama loads models with `num_ctx` 4,096 by default, below this module's default window of 8,192. RAG.md §1 says
  how to align them.
- The held-out set had been run once before the stop-word change; the change came from a dev-set miss (recorded in
  RAG.md §6).

### Stage C results (9 Dec 2026)

Delivered (details in [FILES.md](FILES.md)):
- PDF (unpdf in a worker: deadline, heap limit, page limit), DOCX, XLSX and PPTX readers with page and section
  locations.
- Content check (`415 type_mismatch`), reading status on every attachment (migration 008), truncation shown to people
  and the model.
- OCR hook, off by default, with a required `location: "local" | "remote"`.
- Knowledge from an uploaded file (`attachmentId`).
- Review section `#files` and an e2e test in Chrome.

Findings worth knowing when resuming:
- jsdom's `FormData` is not sent by Node's `fetch`, so uploads cannot be tested in `ChatPanel.test.tsx`. The upload
  UI is covered by the Playwright test "files UI" instead.
- unpdf's serverless build parses on the calling thread, hence the worker.
- `ChatPanel.test.tsx` sometimes failed at file level: its `afterAll` timed out because `app.close()` waited for a
  stream still open from the last test. Every test in the file had passed. The hook now closes open connections first.
- Do not edit files under `packages/server/src` while `npm run verify` runs: the e2e stack runs the API under
  `tsx watch`, which restarts it on a change and breaks the test that is running.
- Files made by python-docx, openpyxl and Chrome's PDF printer were read correctly, Korean included. A formula without
  a saved result reads as empty.

### Stage D results (9 Dec 2026)

Delivered (details in [PROVIDERS.md](PROVIDERS.md); checklist rows 119–131):
- A provider chain: up to 4 fallbacks, tried only before the first text.
- Opt-in retries (default 0).
- Cooldown, used only while another provider is available.
- Context-window eligibility.
- First-token and idle deadlines.
- Local data kept off remote fallbacks unless allowed; `providerPolicy.localOnly`.
- Native `anthropic` and `gemini` adapters.
- `maxOutputTokens` per provider.
- Daily token budgets (`429 budget_exceeded`) and usage counting (migration 009, `GET …/me/usage`, `myUsage()`).
- `Message.answeredBy`, with a "backup model" note in the panel.
- The review section `#providers`.

Checks run (kinds kept apart):

| Check | Kind | Result |
|---|---|---|
| typecheck, build | — | passed |
| unit + integration, memory mode | [mock/adapter] | 264 passed, 19 skipped (opt-in live and PostgreSQL-only tests) |
| unit + integration, PostgreSQL | [mock/adapter] | 281 passed, 7 skipped |
| e2e, memory and PostgreSQL storage | [mock/adapter] | 26 passed each (includes `#providers` and "providers UI") |
| pack:check | — | passed (2.7.0 tarballs, both `private: true`) |
| external:check (fictional apps installing the tarballs) | [external consumer] | headless 23/23, browser 12/12; these apps do not exercise the 2.7 features, so rows 119–131 are not labelled [external consumer] |
| Anthropic and Gemini adapters | [mock/adapter] (fake servers) | passed; **no real cloud call** (no key, no spending approval) |
| Fallback to a real local model (`npm run test:live`) | [real local model] | gemma3:4b answered behind a main model that refused connections; recorded as a fallback; Ollama's counts stored (142 in / 4 out) |

Findings worth knowing when resuming:
- **A queued turn refused for budget came back as a retryable 502.** Found while writing the tests, and fixed: it is
  now `429`, not retryable.
- **`POST …/chat` did not return `answeredBy`** although the stored message had it. Found by the review section, and
  fixed; a server test covers it.
- **Thinking models spend `maxOutputTokens` on thinking.** qwen3.5 with 64 tokens returned no visible text
  (`done_reason: length`). PROVIDERS.md §2 says how to configure for this.
- **A test assumption was wrong, not the code.** The review's chat question retrieved Alice's private note from an
  earlier check. The local mock fallback therefore answered instead of the FAKE cloud, which is the intended rule.
  The e2e test now checks the backup note, whichever fallback answered.
- **An edit made with a Python heredoc turned the escape `\n` into a real newline** in `scripts/fake-upstream.mjs`,
  so the fake upstream did not start. Use the Edit tool for escapes.


### Stage E results (9 Dec 2026)

Delivered (details in [ACTIONS.md](ACTIONS.md); checklist rows 132–139):
- An `app` block per project: `menu` (internal paths, optional roles) and `tools` (typed parameters, optional roles,
  `run: client | server`, `confirm`), checked when the project loads.
- The model is given `open_page` and the tools for **this user only**, plus a short application block in the
  prompt with the page the user is on. Adapters: `openai-compatible`, `ollama`, `mock`.
- Every request from the model is sanitized and then authorized. Unknown or invalid parameters are refused, and a
  refused request offers no button.
- Every click is checked again with the user's roles at that moment (`POST …/check`), by the owner only.
- A confirmation dialog lists every value exactly. Cancel runs nothing.
- Server tools run at most once: claimed in `action_runs` (migration 010), `Idempotency-Key`, and a signed
  assertion with purpose `tool`. A timeout is reported as `tool_outcome_unknown` and never re-run. The
  application's own 401/403 is shown as `tool_refused`.
- The review section `#actions`, with the FAKE application endpoint `/tools` on the fake upstream.

Checks run (kinds kept apart):

| Check | Kind | Result |
|---|---|---|
| typecheck, build | — | passed |
| unit + integration, memory mode | [mock/adapter] | 280 passed, 20 skipped (opt-in live and PostgreSQL-only tests) |
| unit + integration, PostgreSQL | [mock/adapter] | 303 passed, 8 skipped |
| e2e, memory and PostgreSQL storage | [mock/adapter] | 28 passed each (includes `#actions` and "actions UI") |
| pack:check | — | passed (2.8.0 tarballs, both `private: true`; migration 010 included) |
| external:check | [external consumer] | headless 23/23, browser 12/12. These apps do not use `app`, which shows that 2.8 changes nothing for them. Rows 132–139 are not labelled [external consumer] |
| Tool calling with a real local model (`npm run test:live`, `LIVE_TOOL_MODEL`) | [real local model] | qwen3.5: "open the reports page" gave `/reports`; asking for the admin page as a non-admin offered only `/reports`; ticket values `{title: "Printer jam", priority: "high"}` |
| Server tools against a real application | — | **not done**: no real application is connected (out of scope; future per-application task) |

Findings worth knowing when resuming:
- **A Python heredoc turned `\b` in regular expressions into a backspace character** (`providers/mock.ts`). It was
  found by tests and fixed. A scan of the repository found no other control characters. Edit files with escapes
  only with the Edit tool or a node script.
- **The panel's first busy guard was global**, so a quick second click on another button was dropped. It now
  applies to each button separately.
- **jose 6 no longer exports `KeyLike`.** Use `CryptoKey` in tests, as the auth helpers do. Typecheck caught it.
- **The review page showed the queue's manual steps under every chat that keeps its conversation.** Fixed.
- **Open gaps:**
  - the application block is not counted in the context budget;
  - conversation export does not include tool run results;
  - the `anthropic` and `gemini` adapters do not pass tools yet.

Next: **Stage F, voice.**

### Stage F results (9 Dec 2026)

Stage E gaps closed (2.8.1, checklist rows 140–143):
- `anthropic` and `gemini` pass tools in their own formats; arguments that are not a JSON object are dropped.
- `tools: false` marks a model without tool calling; `GET …/app` reports `toolCalling`, and the prompt says so.
- The context budget counts instructions, the application block, tool schemas (also per fallback), history,
  evidence and the answer allowance.
- Export carries tool proposals with outcomes `done`, `failed` or `unknown` as inert records.

Voice delivered (details in [VOICE.md](VOICE.md); checklist rows 144–153):
- Record → transcribe → review/edit in the message box → Send through the normal queue. Nothing is sent by itself.
- Read aloud / Stop speaking per answer; auto-read off by default.
- **Server route:**
  - identity is verified before the body is read;
  - the container is recognised from the bytes (WAV, Ogg, WebM, MP4);
  - size and duration limits;
  - per-user single flight, rate, project ceiling and daily audio budget;
  - deadline, cancel on disconnect, no retries;
  - audio in memory only, no transcript in logs;
  - usage in audio seconds (migration 011).
- **Services:** `mock` and `whisper-http` (local, or remote only with `allowRemote` and never under `localOnly`).
- **Clients:** React panel and widget (`voice`), embed (`voice` / `data-voice`), headless `client.transcribe`, and a
  `@triple-h/chatbot/voice` subpath without React or server code.
- **Review section `#voice`:** 13 checks, a real or SIMULATED microphone, and manual steps.

Checks run (kinds kept apart):

| Check | Kind | Result |
|---|---|---|
| typecheck, build | — | passed |
| unit + integration, memory mode | [mock] + [simulated device] + [real fixtures] | 343 passed, 24 skipped (opt-in live and PostgreSQL-only tests) |
| unit + integration, PostgreSQL (server) | [mock service] | 346 passed, 12 skipped |
| e2e, memory and PostgreSQL storage | [simulated browser device] + speech stub | 34 passed each (includes `#voice` and `voice.spec.ts`) |
| pack:check | — | passed (2.9.0 tarballs, `private: true`; migration 011 and `dist/voice` included; no React in `dist/voice`) |
| external:check | [external consumer] | headless 27/27 (4 voice checks: bytes from Node, no browser API), browser 12/12 (no mic when the host leaves voice off; mic in the HTML embed with `voice: true`) |
| Real speech recognition (`LIVE_WHISPER_URL`) | [real service] | **not run**: no Whisper-compatible service or model here; nothing was downloaded |
| Real microphone | [real device] | **not run**: no microphone on this machine |
| Cloud transcription / cloud tool calling | [real cloud] | **not run**: no keys or approval |

Findings worth knowing when resuming:
- **The CORS preflight did not allow `x-audio-duration-ms`**, so every real browser upload failed. The jsdom tests
  could not see it (Node's fetch skips CORS); the Chrome e2e test found it.
- **The audio usage write was not awaited.** On PostgreSQL, a quick second recording could pass the daily budget.
  Now awaited.
- **Auto-read:** a streamed answer can reach the panel already settled, with a new id. It now keys on "an answer was
  being generated", not on turn ids.
- **Recorded formats:** Chrome here records only WebM/Opus. The Ogg and MP4 parsers have not met a real browser
  recording.

Next: **Stage G, operations.**
