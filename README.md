# @triple-h/chatbot

[![Version](https://img.shields.io/badge/version-1.1.0-blue.svg)]()
[![License](https://img.shields.io/badge/license-Internal-lightgrey.svg)]()
[![React](https://img.shields.io/badge/react-18%20%7C%2019-61dafb.svg)]()

Reusable voice + text chatbot module for multi-agent platforms. Drop it into any agent (VIP, Meeting, Asset, Smart Helmet, Health) and get a working assistant — voice, text, image, file upload, real-time alerts, and self-improvement — in three lines.

```tsx
import { ChatbotOverlay } from "@triple-h/chatbot";
import { agentConfig } from "./chatbot.config";

<ChatbotOverlay config={agentConfig} />
```

That's it.

## The 5 pillars (all in v1.0)

| Pillar | What it does |
|---|---|
| 🧠 **TALK** | Natural-language Q&A with LLM-driven intent matching, conversation memory, per-agent knowledge base. |
| ⚡ **ACTION** | Navigation, triggers, multi-step workflows with variable passing, UI commands, LLM-generated JS scripts (with confirmation), per-target highlight. |
| 👁 **PERCEPTION** | Voice (MediaRecorder + Whisper/Gemini), text, image (Gemini Vision), PDF / Excel / CSV / DOCX upload, camera capture, paste/drag-drop, sensor passthrough. |
| 📢 **PROACTIVE** | WebSocket-pushed notifications spoken unprompted; per-agent filtering; first-load briefings; programmatic `window.__chatbotPush()`. |
| 🔁 **SELF-IMPROVE** | Auto-vocabulary expansion, correction learning, auto-FAQ caching, length-preference detection, topic affinity, performance dashboard, skill-gap discovery. |

## v1.1.0 — Streaming + multi-agent routing

Two infrastructure additions that turn the module from "drop-in chatbot" into a real platform that fits production multi-agent backends (OpenClaw, OpenAI, vLLM, custom orchestrators).

```ts
const config: AgentConfig = {
  // ... existing v1.0 fields
  streaming: {
    protocol: "openai-stream",     // or "sse" or "json"
    endpoint: "/api/chat",          // override default URL
    // bodyBuilder, tokenExtractor — optional, for custom backends
  },
  subAgents: [
    { id: "lease-agent", name: "Lease", description: "Rent + tenants" },
    { id: "legal-agent", name: "Legal", description: "Contracts + compliance" },
  ],
  subAgentRouting: "auto",
};
```

The chatbot streams responses token-by-token (matches modern UX) and dispatches across N domain backends (orchestrator pattern). v1.0 configs continue to work unchanged — both fields are opt-in.

See [`CHANGELOG.md`](./CHANGELOG.md) for the full stable API contract.

## Install

### Local file dependency (during development)
```json
{
  "dependencies": {
    "@triple-h/chatbot": "file:../chatbot-module"
  }
}
```

### Git dependency (after this repo is hosted)
```bash
npm install git+https://github.com/tripleh-aiteam/chatbot-module.git#v1.0.0
```

### Build
```bash
npm install        # only needed once for typescript + @types/react
npm run build      # tsc -p tsconfig.build.json → outputs dist/
```

## Each agent's responsibilities

The module ships with **zero agent-specific code**. Each consuming agent provides:

1. **Frontend config** (`chatbot.config.ts`) — `AgentConfig` object: identity, intents, knowledge base, theme, privacy.
2. **Backend endpoints** (or use the shared orchestrator):
   - `POST /chatbot/talk` — natural-language Q&A
   - `POST /chatbot/transcribe` — voice → text
   - `POST /chatbot/perceive` — image / PDF / Excel / etc → text
   - `POST /chatbot/proactive/emit` — push events to all chatbots
   - `GET /chatbot/health` — self-improve metrics
   - Plus 4 more — see the v1.0 stable API contract

## Privacy controls (HIPAA / financial / wearable)

```ts
{
  privacy: {
    logQueries: false,           // never persist user queries
    logReplies: false,           // never persist replies
    redactPatterns: [            // regex patterns scrubbed before persistence
      "\\d{3}-\\d{2}-\\d{4}",   // SSN
      "[\\w.+-]+@[\\w-]+\\.[\\w.-]+", // email
    ],
    dropAfterDays: 30,           // retention policy
    disableSelfImprove: true,    // kill the entire learning pipeline
  }
}
```

## Compatibility

- **React** 18 or 19
- **Next.js** 14, 15, or 16 (when using Next 16 + Turbopack with `file:` deps on Windows, pin `next dev --webpack`)
- **Tailwind** 3 or 4 (v4: add `@source` directive to scan the package's `src/`)

## Module version vs backend version

The package exports `MODULE_VERSION = "1.0.0"`. The backend exposes `GET /chatbot/version`. Compare on mount and warn on MAJOR mismatch.

## Examples

See `examples/` for a complete agent config (Asset Manager — real-estate portfolio).

## Roadmap

- v1.1 — multi-agent collaboration (chatbot consults other agents' chatbots)
- v1.2 — long-term memory across sessions
- v1.3 — Slack / Teams / Discord adapters
- v2.0 — sensor SDK for Smart Helmet / Health (per-agent vitals integration)
