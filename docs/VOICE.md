# Voice input and read-aloud (2.9)

The flow is **Record → Transcribe → check and edit the text → Send → (optionally) read the answer aloud**.

- A transcript is **never sent by itself**. It is put in the message box, and the user sends it with the normal
  Send button, through the normal queue.
- This is not a real-time voice conversation. Nothing listens continuously, and nothing is spoken unless the user
  asks for it.

## Turning it on

Voice needs two things, so a project and a host each decide for themselves:

1. **The project offers it** (server configuration, `projects.json`):

```json
"voice": {
  "transcription": { "kind": "mock" },
  "speech": { "mode": "browser" }
}
```

2. **The host shows it.** It is off unless the host sets it:

| Consumer | How |
|---|---|
| React panel / widget | `<ChatPanel voice />` or `voice={{ autoRead, readAloud, maxSeconds, capture, speech }}` |
| Universal embed | `mount({ …, voice: true })` or `<script … data-voice="on">` |
| Headless (Node, other runtimes) | `client.transcribe(bytes, { contentType, language })`. No browser API is needed. |

If the project offers no voice, the panel shows no microphone and no Read aloud button, even with `voice` set. A
2.8 panel ignores the new fields.

### `voice.transcription`

| Field | Default | Meaning |
|---|---|---|
| `kind` | — | `"mock"`: deterministic, returns one fixed sentence per language and listens to nothing. `"whisper-http"`: an OpenAI-compatible `POST /v1/audio/transcriptions` service. |
| `url`, `model` | — | whisper-http only. `url` may be `"env:NAME"`. |
| `location` | — | whisper-http only, **required**: `"local"` (infrastructure you control) or `"remote"`. |
| `allowRemote` | false | Must be `true` for a remote service. Refused under `providerPolicy.localOnly`. |
| `apiKey` | — | `"env:NAME"` or `"file:PATH"` only. It stays on the server. |
| `maxSeconds` | 60 | Longest recording (1–600). The panel stops recording at this length. |
| `maxBytes` | 5 MiB | Largest upload (hard ceiling 25 MiB). |
| `timeoutMs` | 30000 | Deadline for the service. |
| `maxConcurrent` | 4 | Transcriptions at once, per project. |
| `perUserPerMinute` | 10 | Per user. |
| `dailySecondsPerUser` | — | Optional daily audio budget per user (UTC day). |
| `faults` | — | Mock only, **development only**: `?fault=fail|slow|hang|empty`. Refused when `CHATBOT_ENV=production`. |

`enabled: false` switches voice off without deleting the settings.

### `voice.speech`

- `mode: "browser"` (the default) or `"off"`.
- `localVoicesOnly: true` keeps only the voices the browser marks as local.
- Under `providerPolicy.localOnly`:
  - speech is `"off"` unless you set `mode: "browser"`;
  - it then always uses `localVoicesOnly`;
  - `localVoicesOnly: false` is refused.

## What the client is told

`GET /v1/projects/:id` → `features.voice`:

```json
{ "transcription": { "service": "mock", "location": "local", "maxSeconds": 60, "maxBytes": 5242880,
                     "formats": ["audio/webm (Opus)", "audio/ogg (Opus)", "audio/mp4 (AAC)", "audio/wav (PCM)"] },
  "speech": { "mode": "browser", "localVoicesOnly": false } }
```

It never includes the service address, model or key. `simulatedFaults: true` appears only for development
projects.

## The transcription route

`POST /v1/projects/:id/transcriptions?language=en|ko`

- **Body:** the raw recording.
- **`Content-Type`:** an audio type, for example `audio/webm;codecs=opus`.
- **`x-audio-duration-ms`:** optional; used only when the container carries no length.
- **Response:**

```json
{ "text": "…", "language": "en", "durationMs": 3720, "durationVerified": true, "container": "webm", "codec": "opus",
  "service": { "kind": "mock", "location": "local" } }
```

Checks, in order:

1. **Before the body is read:**
   - verified identity, the same as every route (401/403);
   - voice is on (404 `voice_not_enabled`);
   - the declared length is within `maxBytes` (413);
   - the type is an audio container (415).
2. **Limits:**
   - one transcription per user at a time (429 `transcription_busy`);
   - the per-minute rate (429 `rate_limited`);
   - the project ceiling (429 `transcription_busy`);
   - the daily audio budget (429 `budget_exceeded`).
   - A refused request does not use up the per-minute allowance.
3. **The bytes decide what the file is.**
   - WAV, Ogg (Opus/Vorbis), WebM/Matroska (audio only) and MP4/M4A (AAC/Opus, audio only) are parsed. A video
     track is refused.
   - A container that does not match the `Content-Type` is refused (415).
   - Truncated or corrupt data gets 400 `malformed_audio`.
   - The extension and the declared type are never trusted alone.
4. **Duration:**
   - measured from the container where possible;
   - longer than `maxSeconds` + 0.5 s (recorder overshoot) gets 422 `audio_too_long`;
   - shorter than 0.3 s gets 422 `audio_too_short`.
5. **The service call:**
   - past the deadline: 504 `transcription_timeout`;
   - service error: 502 `transcription_failed`;
   - service unavailable: 503 `transcription_unavailable`.
   - It is **never retried automatically**; the user decides whether to record again.
6. **Usage:** audio seconds are recorded as provider `transcription:<kind>` (migration `011_voice_usage.sql`).
   `GET …/me/usage` returns `user.audioSeconds`. Transcriptions are not counted as chat requests.

**Cancel.** When the client goes away (Cancel transcription, a closed tab), the service call is aborted and the
audio is released at once.

- With whisper-http, a request the service **already received** may still be processed there. The chatbot discards
  the result, but it cannot recall what the service has already seen.
- The panel says the result "is discarded", not that the service never got it.

## Formats: what was actually tested

| Browser / source | Recording type | Tested how |
|---|---|---|
| Google Chrome (installed, Windows) | `audio/webm;codecs=opus` | Real MediaRecorder with Chrome's **simulated** capture device fed by the fixture WAV (e2e `voice.spec.ts`; `scripts/record-voice-fixtures.mjs`) |
| WAV 16 kHz mono PCM | `audio/wav` | Fixture files, server parsing and API tests |
| Ogg/Opus, MP4/AAC | `audio/ogg`, `audio/mp4` | Parser unit paths only. **Not** produced by a real browser here: Firefox (Ogg) and Safari (MP4) were not available |

In this Chrome, `MediaRecorder.isTypeSupported` was true for `audio/webm;codecs=opus` and `audio/webm`. The e2e
test records the full list as an annotation. The recorder negotiates the type at run time from
`PREFERRED_RECORDING_TYPES` and never assumes WebM.

## Browsers, embeds and permissions

- **Secure context.** The microphone works only on `https://` pages or `http://localhost` / `http://127.0.0.1`.
  On other `http://` pages the button stays visible but explains why it cannot record.
- **Iframes.** A page that frames the chatbot must allow it: `<iframe src="…" allow="microphone">`.
  - A `Permissions-Policy: microphone=()` header on the host page blocks it.
  - The universal embed renders in a Shadow DOM, not an iframe, so it uses the host page's permission.
- **Permission is asked only from a click** on the microphone button. A refusal is explained, with how to allow it
  in the browser's site settings.
- **One recording at a time** in the page.
- **Leaving the page** (`pagehide`), unmounting the panel, switching account, project or conversation, Discard and
  Stop all stop every microphone track. No object URLs are created.

## Read aloud

- Every finished answer has **Read aloud**, which becomes **Stop speaking** while it plays.
- **Read new answers aloud** is off by default. When on, it reads only answers that finish while the panel is open,
  never history.
- **The text is prepared separately from the Markdown** (`prepareSpeechText`):
  - formatting marks, headings, list markers and citation markers `[1]` are removed;
  - code blocks become "Code omitted." / "코드는 생략합니다.";
  - raw URLs become "link" / "링크";
  - tables are read row by row;
  - words and numbers (`3.5%`, `1,204`) are kept.
- **Voices:**
  - exact region first (en-US, ko-KR), local voices first, then any voice of the language;
  - with `localVoicesOnly`, no local voice means a clear "no suitable voice" message instead of a silent online
    voice.
- **Speech stops** on a conversation switch, on New chat and on unmount.
- **Browser voices are not guaranteed to be offline.**
  - Many "online" / "Natural" voices send the text to the browser vendor's service.
  - `localService` is the browser's own claim; this module cannot verify it.
  - Nothing here is an on-premise speech service.
  - For strict local-only operation, leave `speech.mode` `"off"` (the default under `localOnly`) or require
    `localVoicesOnly`.
  - A self-hosted speech service can be plugged in with the `speech` option (a `SpeechPlayer`). None is shipped.

## Four different stops

| Control | What it does |
|---|---|
| **Stop recording** | Ends the recording and transcribes it. |
| **Discard recording** / **Cancel transcription** | Throws the recording or its result away. Nothing reaches the box. |
| **Stop speaking** | Ends read-aloud. |
| **Stop** (existing) | Stops the answer being generated. Recording and transcribing do not affect it. |

The bar shows one state at a time: **Recording 0:03 / 1:00**, **Transcribing…** or **Reading aloud…**. The answer
being written keeps its own Stop button. Status changes are announced (`role="status"`). The buttons are at least
44 × 44 px, and the pulsing dot stops under `prefers-reduced-motion`.

## Privacy

- **Audio is temporary.**
  - The server holds a recording **in memory only**, for the length of one request. It is never written to disk,
    the database, the logs, an attachment or a backup.
  - After success, failure, timeout or cancel the buffer is released. A crash leaves nothing behind, because
    nothing was written.
  - The browser keeps the recording only until it is uploaded.
  - There is **no option to keep audio** in 2.9. Because nothing is kept, there is nothing for export, deletion,
    retention or backup to handle.
- **Logs** carry the outcome, container, codec, size, duration and the transcript's **character count**, never the
  text or the audio.
- **The transcript is not stored** while the user reviews it. Once the user presses Send it becomes an ordinary
  message, with the same storage, export, deletion and retention as typed text. The panel says this ("Nothing is
  sent as a message until you press Send").
- **A late transcript never reaches another composer.**
  - Each transcription belongs to the project, user and conversation it started in.
  - If any of them changes, or the user cancels, or the panel unmounts, the request is aborted and its result
    dropped.
  - A new chat receiving its first id is not a switch.
- **Expired sign-in (401):** the text already in the box is kept, the bar says to sign in again, and nothing is
  sent or retried after reconnecting.

## Quality rubric (real recognition)

Exact punctuation never decides a result.

- **Normalisation:** lower case, punctuation removed, spaces collapsed, number words one–ten as digits.
- **English:** word error rate (WER) ≤ 0.25.
- **Korean:** character error rate (CER) on the text without spaces ≤ 0.25, because spacing differs between
  systems.

Implemented in `packages/server/test/live-whisper.test.ts`. It is opt-in and nothing is downloaded:

```bash
LIVE_WHISPER_URL=http://127.0.0.1:9000/v1/audio/transcriptions LIVE_WHISPER_MODEL=base \
  npx vitest run --project server packages/server/test/live-whisper.test.ts
```

**Fixtures** are in `apps/showcase/public/review-fixtures/`. They hold fictional sentences in the Windows SAPI
voices (Zira en-US, Heami ko-KR), plus the same audio recorded by Chrome. See `voice-fixtures.json`.

## What is and is not verified (2.9.0)

| Path | Kind | Status |
|---|---|---|
| Container sniffing and limits on real recordings | real fixtures | verified |
| API: limits, faults, timeout, cancel, auth, usage, logs (memory + PostgreSQL) | mock service | verified |
| whisper-http request format and errors | FAKE local HTTP server | verified (adapter only) |
| Chrome MediaRecorder → server (WebM/Opus) | simulated browser device | verified (e2e) |
| Panel flows, late results, unmount, 401 | simulated device + mock (jsdom) | verified |
| Read aloud / Stop | speech **stub** | verified (no audible voice checked) |
| Real speech recognition (local Whisper) | real service | **not done**: no Whisper-compatible service or model on this machine |
| Real microphone | real device | **not done**: no microphone here |
| Cloud transcription | real cloud | **not done**: not configured or approved |
| Firefox (Ogg) / Safari (MP4) recording | real browsers | **not done**: not installed |
