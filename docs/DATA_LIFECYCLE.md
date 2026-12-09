# Conversation data lifecycle (2.3)

How conversation data is exported, deleted, cleaned up, expired and kept deleted after a restore. This describes what
the reference server (`@triple-h/chatbot-server`) does. **It is a technical description, not a legal compliance
certification.** Whether it meets a particular law, contract or policy is for the operator to decide. That decision
covers data subject requests, retention duties and the processing agreements with model providers.

Contents: [1. Data inventory](#1-data-inventory) · [2. Export](#2-export) · [3. Deletion](#3-deletion) ·
[4. File clean-up (outbox)](#4-file-clean-up-outbox) · [5. Retention](#5-retention) ·
[6. Where data lives, and what deletion reaches](#6-where-data-lives-and-what-deletion-reaches) ·
[7. Restore without resurrection](#7-restore-without-resurrection) · [8. Operator commands](#8-operator-commands) ·
[9. Development review controls](#9-development-review-controls) · [10. Limits](#10-limits)

## 1. Data inventory

| Data | Where (PostgreSQL) | Belongs to | On conversation deletion |
|---|---|---|---|
| Conversation (title, owner, timestamps) | `conversations` | the conversation | deleted |
| Messages (text, status, citations, recorded actions, attachment ids) | `messages` | the conversation | deleted |
| Waiting/finished queue items (text of submitted messages, options, error codes, sign-in snapshot) | `queue_items` | the conversation | deleted |
| Answer runs (worker lease, partial text) | `queue_runs` | the conversation | deleted; a running answer is asked to stop |
| Queue state (paused/reason) | `conversation_queues` | the conversation | deleted |
| Attachment record (name, type, size, extracted text, storage key) | `attachments` | the uploading user | deleted **only if no other conversation's messages or queue items link it** |
| Attachment file | attachment storage (`CHATBOT_ATTACHMENTS_DIR`) | the attachment record | removed by the clean-up worker after the record is deleted |
| Knowledge documents and chunks | `documents`, `chunks` | managed separately (owner / sharing rules) | **never deleted** by conversation deletion or retention |
| Deletion ledger (ids, times, reason, owner hash) | `conversation_deletions` | operations | written; holds no content |
| File clean-up jobs (storage key, attempts, error code) | `cleanup_jobs` | operations | written; holds no content |
| Retention activations and run records (counts) | `retention_activations`, `retention_runs` | operations | unchanged |
| Server tool runs: who, status, the application's short reply, error code, times (2.8; no parameters) | `action_runs` | conversation (by message) | deleted with the message; **not** in the export yet |
| Daily token counts per user, provider and model (2.7; no text) | `usage_daily` | operations (budgets) | unchanged: counts stay until an operator removes old days |

Rules that follow from the table:

- **Conversation-owned** data is everything in the first five rows. Deletion removes all of it in one transaction.
- **Shared** data is an attachment that more than one conversation links. Ownership comes only from stored links
  (`messages.attachment_ids` and `queue_items.attachment_ids`), **never from file names**. An attachment is deleted when
  the last conversation that links it is deleted.
- **Independently retained** data is knowledge documents, and uploads that were never linked to a message. Uploads
  have their own expiry ([5.4](#54-unlinked-uploads)). Knowledge documents are kept even when an answer in the deleted
  conversation cited them.
- **Token counts** (`usage_daily`, 2.7) hold the user's subject, the day, the provider and the numbers, never text.
  They are not removed by conversation deletion or retention. An operator can delete old days with SQL
  (`DELETE FROM usage_daily WHERE day < …`); user-level deletion of them is part of Stage G.
- Memory mode (`CHATBOT_STORAGE=memory`) keeps the same structures in process memory. Everything there is lost on
  restart anyway.

## 2. Export

`GET /v1/projects/:projectId/conversations/:conversationId/export?format=json|markdown` (authenticated, owner only).

- **JSON** (`triple-h-chatbot.conversation-export`, version 1) is the complete record of what the user can see. It holds
  conversation metadata, every message with its role, status (complete / cancelled / error), timestamps, citations,
  attachment metadata and recorded actions, the queue state, and submissions that were never answered (waiting, removed
  or failed, with their error code).
- **Markdown** is a readable transcript of the same data. Message text is HTML-escaped, and code fences are chosen so
  that message text cannot break out of them.
- Every export carries `notices`, which the UI shows next to the export buttons:
  - *Attachments* are listed by name, type and size. **File contents are never included.**
  - *Recorded actions* are inert history (`{ inert: true, action }`). Nothing is run when the file is opened or imported.
  - *Citations*: a source the user can no longer open is marked `available: false`, and its excerpt is removed. The
    export never contains excerpts from currently inaccessible sources.
  - *Export is not model input*: exporting shows what is stored. It does not make the text available to future answers.
    Earlier answers based on sources that are no longer accessible stay withheld from the model, as described in
    SECURITY.md §3.
- Never included: tokens, API keys, credentials, storage keys and paths, extracted attachment text, provider
  configuration, retrieval provenance, internal source references, other users' data.
- Response headers: `content-disposition: attachment; filename="chatbot-conversation-YYYY-MM-DD-xxxxxxxx.json|md"` (date
  and the first 8 hex characters of the id, nothing user-controlled), `cache-control: no-store` and
  `x-content-type-options: nosniff`.
- **Bounded size**: more than 5,000 messages, or more than 20 MiB of output, is refused with
  `413 export_too_large`. An export is never cut short silently.
- The export is read in one consistent snapshot (REPEATABLE READ). An export that races a deletion is therefore either
  complete or `404`.
- Another user, another tenant, an unknown id and an already deleted conversation all get the same `404`.

## 3. Deletion

`DELETE /v1/projects/:projectId/conversations/:conversationId` (authenticated, owner only) returns:

```json
{ "conversationId": "…", "deleted": true, "alreadyDeleted": false, "stoppedAnswers": 1, "attachmentsDeleted": 1, "attachmentsKept": 0 }
```

- **One transaction.** It locks the queue row and the conversation, then the runs, then the linked attachments. In
  that transaction it:
  - deletes the runs, queue items, messages, queue row and conversation, and every attachment record no other
    conversation links;
  - writes the clean-up jobs for those files and the ledger entry.
  The result commits as a whole or not at all.
- **Immediately unavailable.** After commit, every read, submit, stream, export and edit returns `404`.
- **Repeating is safe.** Within the ledger's retention, the owner gets `alreadyDeleted: true` and nothing else
  happens. Anyone else gets the same `404` as for an id that never existed, so deletion does not reveal that the
  conversation existed.
- **Running and waiting answers.** Waiting messages are deleted, so they never start. A running answer is aborted at
  once in this process, and through `pg_notify` (`deleted:<id>`) in other server processes. A worker that is still
  running finds its run row gone: heartbeats, checkpoints and the final save all fail their fence, and its result is
  discarded. **Late workers cannot restore anything.**
- **Text already sent to a model provider cannot be recalled.** Stopping an answer stops further generation and stops
  storing it. It does not remove what the provider has already received (see §6).
- **Watching tabs.** Event streams for the conversation receive `conversation.deleted` and end. The client does not
  reconnect. The React panel clears the view and says the conversation was deleted elsewhere.
- **Concurrency.** These races are tested in memory and PostgreSQL modes (`packages/server/test/lifecycle.test.ts`):
  - delete vs answer completion;
  - delete vs queue claim;
  - delete vs attachment linking (submit/edit lock linked attachments `FOR KEY SHARE`, so an attachment is either
    linked by the other conversation and kept, or deleted with the link refused);
  - delete vs event-stream reconnect and export;
  - many concurrent deletes (exactly one deletes; one ledger entry; one clean-up job per file).

**New chat is not Delete.** New chat starts an empty conversation and keeps the old one. Only *Delete conversation…*,
after a confirmation dialog, removes data.

## 4. File clean-up (outbox)

The database and the file storage are **not** atomic together. The deletion transaction therefore records the intent
(`cleanup_jobs`, one row per file) in the same commit that deletes the attachment record. A worker carries out the
intent afterwards:

- It claims due jobs with a lease (`FOR UPDATE SKIP LOCKED`), so several server processes share the work without
  deleting a file twice.
- Deleting a file that is already gone counts as success, which makes retries idempotent.
- A failure records only the error code (for example `EBUSY`), never message text, file names or paths. The retry
  waits 5 s, doubling up to 1 h. The job stays `pending` until it succeeds.
- Deletions wake the worker at once. It also polls every 30 s (`CHATBOT_CLEANUP_INTERVAL_SECONDS`).
- Status and manual runs: `chatbot-server cleanup status` and `chatbot-server cleanup run [--retry-now]`.

Between the commit and the clean-up, a file can still exist on disk for a short time. Nothing references it, and no
API can reach it.

## 5. Retention

### 5.1 Policy (server-controlled, per project)

In `projects.json`:

```json
"retention": {
  "conversations":    { "enabled": true, "maxAgeDays": 90 },
  "unattachedUploads": { "enabled": true, "maxAgeHours": 24 }
}
```

- `enabled` must be written as `true` or `false`. A missing block means **no automatic expiry**, and so does
  `"enabled": false`.
- `maxAgeDays` ranges from 1 to 3650 and `maxAgeHours` from 1 to 8760. Clients cannot set or change the policy.
- **Age is measured from the last meaningful activity** (`conversations.updated_at`). That clock moves when a message
  is added or submitted, a waiting message is edited, or an answer starts or finishes. It does **not** move for polling
  the queue, listing conversations, reading messages, exporting, event-stream heartbeats or reconnects. These rules are
  tested.

### 5.2 Nothing is deleted until an operator activates it

A policy only runs after an operator has seen its effect and confirmed it:

```bash
chatbot-server retention plan --project support          # dry run: what would be deleted now, and the TOTAL
chatbot-server retention activate --project support --confirm 37   # must equal the TOTAL the dry run shows
chatbot-server retention run --project support           # apply now (the server also applies it on its schedule)
chatbot-server retention deactivate --project support    # stop
```

- An activation stores the **policy hash**. If `projects.json` changes later (a shorter age, uploads enabled, and so
  on), the status becomes `policy_changed`, and **nothing is deleted** until the new policy is planned and activated.
  The server logs a warning once.
- `--confirm` must match the current dry-run total exactly. Otherwise the command fails with `409 count_mismatch` and
  changes nothing.
- Status values: `disabled` (no automatic expiry), `not_activated`, `active` and `policy_changed`.
- Use only fictional data when you try this in development. The review page does exactly that
  ([§9](#9-development-review-controls)).

### 5.3 How a sweep runs

- **Same path as owner deletion.** Each expired conversation goes through the deletion transaction in §3: ledger
  reason `retention`, its attachments handled the same way, a running answer aborted. Expiry is checked again under the
  lock, so a conversation that becomes active while the sweep runs is skipped.
- **Bounded.** A sweep handles 100 conversations per batch and at most 10 batches per run
  (`CHATBOT_RETENTION_BATCH` and `CHATBOT_RETENTION_MAX_BATCHES`). Anything left is handled by the next run.
- **Multi-process.** A PostgreSQL advisory lock per project lets one process sweep at a time. Others report `busy` and
  skip that run. This is tested with two storage instances.
- **Active answers have a bounded grace period.** An expired conversation with an answer running now is deferred for
  up to 1 hour past its expiry. The dry run reports these as `deferredActive`. After that it is deleted anyway, and
  the answer is stopped.
- **Observable.** Every run is recorded in `retention_runs` (counts, batches, error code). The dry run shows the last
  runs and the clean-up status.
- **Schedule.** The server applies active policies every `CHATBOT_RETENTION_INTERVAL_MINUTES` (default 60; `0` turns
  the timer off, so sweeps run only from `chatbot-server retention run`, for example from cron). Several server
  processes can run the same schedule safely, because of the lock.

### 5.4 Unlinked uploads

An upload that has not been linked to any message or waiting message after `unattachedUploads.maxAgeHours` (counted
from upload time) is deleted with its file. The run uses the same outbox, activation and dry-run total. An upload being
linked at that moment is skipped (`SKIP LOCKED`) and looked at again in the next run. Linked uploads never expire on
their own; they go with the last conversation that links them.

## 6. Where data lives, and what deletion reaches

| Place | Reached by deletion and retention? |
|---|---|
| Live PostgreSQL tables (§1) | **Yes**, in the deletion transaction. |
| Attachment files | **Yes**, through the clean-up worker (§4), shortly after the commit. |
| Browser `localStorage` | Only the id of the open conversation is stored. The panel removes it after a deletion. |
| Server logs | **No.** The server is designed to log ids, routes, status codes and error codes, not message text. Logs are kept by your logging system under its own retention. |
| PostgreSQL write-ahead log, replicas, disk blocks | Deleted rows remain until PostgreSQL vacuums them and the WAL is recycled, and replicas apply the change on their own schedule. This is not a secure erase. |
| Database and file **backups** | **No.** Backups keep what existed when they were taken. Use §7 when restoring. Expire backups by your own backup policy. |
| **Model providers** (cloud or self-hosted) | **No.** Text sent to a provider while answering is governed by that provider's retention and your agreement with it. Stopping an answer does not recall what was already sent. |
| Exported files | **No.** An export is a copy under the user's control. |
| **Voice recordings** (2.9) | **Nothing to delete:** a recording is held in server memory for one request and never stored, logged or attached. |
| **Transcripts before Send** (2.9) | **Not stored.** Once the user presses Send the text is an ordinary message, covered by everything above. |
| **Transcription services** | **No.** Audio sent to a Whisper-compatible service is governed by that service's own retention. Cancelling does not recall what it already received. |

## 7. Restore without resurrection

Restoring an older backup would bring deleted conversations back. The deletion ledger prevents that. It holds only
the conversation id, project, tenant, an owner hash, the reason, the attachment ids and the time; no content.

1. **Before restoring**, export the ledger from the current database:
   `chatbot-server deletions export --out ledger.json [--since 2026-01-01]`. Store it like other operational data.
2. Restore the database backup and the attachment files from the same point in time.
3. Run the migrations (`chatbot-server migrate`).
4. **Before** the server starts accepting users, re-apply the ledger:
   `chatbot-server deletions reapply --in ledger.json`.
   This deletes every listed conversation the backup brought back (reason `reapplied`) and its unshared attachments,
   and writes the original ledger entries back. Running it twice changes nothing.
5. Remove the restored files: `chatbot-server cleanup run`, or start the server and let the clean-up worker do it.

The owner hash is `sha256(tenant, project, subject)`. It is **pseudonymous, not anonymous**: someone who knows a
subject can compute the hash. Treat the ledger export as internal operational data.

## 8. Operator commands

All lifecycle commands need `CHATBOT_STORAGE=postgres`. They read `.env`, `CHATBOT_PROJECTS_FILE` and `DATABASE_URL`
like `chatbot-server start`, and they print counts and ids, never content.

```text
chatbot-server migrate                                   # applies 005_data_lifecycle.sql
chatbot-server retention plan [--project <id>] [--json]
chatbot-server retention activate --project <id> --confirm <total>
chatbot-server retention run [--project <id>] [--batch 100] [--max-batches 10]
chatbot-server retention deactivate --project <id>
chatbot-server cleanup status | run [--retry-now]
chatbot-server deletions export --out <file> [--since <ISO date>] [--project <id>]
chatbot-server deletions reapply --in <file>
```

| Environment variable | Default | Meaning |
|---|---|---|
| `CHATBOT_RETENTION_INTERVAL_MINUTES` | 60 | How often active policies run (`0` = no timer) |
| `CHATBOT_RETENTION_BATCH` | 100 | Conversations per batch |
| `CHATBOT_RETENTION_MAX_BATCHES` | 10 | Batches per run |
| `CHATBOT_CLEANUP_INTERVAL_SECONDS` | 30 | File clean-up poll |

## 9. Development review controls

`"devLifecycleControls": true` on a project registers `/v1/projects/:p/dev/lifecycle/*`. These routes can:

- simulate file-deletion failures;
- back-date one of the caller's own conversations;
- activate, run or deactivate retention from the browser.

They also wrap attachment storage with a fault injector. **The server refuses to start with this flag unless
`CHATBOT_ENV=development`**, and without it the routes do not exist (`404`). The review page
(`http://127.0.0.1:4310/review.html#lifecycle`, project `review-lifecycle`) uses only fictional users and data.

## 10. Limits

- Conversations are deleted one at a time, by their owner or by retention. There is no "delete all my data" endpoint
  and no administrator deletion of another user's conversations yet.
- Knowledge documents are managed separately (`DELETE /documents/:id`). Deleting a conversation never deletes them,
  and retention does not expire them.
- Deleted rows and files are not securely wiped (see §6). Backups, logs and provider-side copies are outside this
  module.
- Memory mode keeps activations and the ledger only in process memory. The command-line tools need PostgreSQL.
