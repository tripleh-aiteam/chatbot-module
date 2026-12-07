> **Legacy (1.x) guide, kept for existing integrations.** In 2.0.0 the package moved to `packages/chatbot/` in this
> repository, so a `file:` dependency now points at `…/chatbot-module/packages/chatbot` (build it first with
> `npm run build -w @triple-h/chatbot`). The generated-code `script` action was removed. For new integrations use
> [../INTEGRATION.md](../INTEGRATION.md); for upgrading see [../MIGRATION.md](../MIGRATION.md).

# Integration Guide — `@triple-h/chatbot`

How to drop the chatbot module into a consuming agent. Two paths:

1. **Native React/Next.js host** (e.g. Asset Agent, VIP Agent, AI Recruiter) — first-class, three lines.
2. **Non-React host** (e.g. Meeting Agent on FastAPI + Jinja) — embed via iframe or web-component build.

---

## Path 1 — React / Next.js host

Reference implementation: [`Asset Agent dashboard`](https://github.com/tripleh-aiteam/Asset_Agent).

### 1. Add the dependency

`package.json`:

```json
{
  "dependencies": {
    "@triple-h/chatbot": "file:../../chatbot-module"
  }
}
```

For Git-hosted version, swap with `git+https://github.com/tripleh-aiteam/chatbot-module.git#v1.0.0`.

### 2. Next.js config (Next 14 / 15 / 16)

`next.config.ts`:

```ts
import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  transpilePackages: ["@triple-h/chatbot"],
  turbopack: {},
  webpack(config) {
    config.resolve = config.resolve || {};
    config.resolve.alias = {
      ...(config.resolve.alias as Record<string, unknown>),
      "@triple-h/chatbot": path.resolve(__dirname, "node_modules/@triple-h/chatbot"),
    };
    return config;
  },
};
export default nextConfig;
```

On **Next 16 + Turbopack + Windows**, pin webpack in `package.json`:

```json
"scripts": { "dev": "next dev --webpack" }
```

### 3. Tailwind v4 — scan the package

`src/app/globals.css`:

```css
@import "tailwindcss";
@source "../../node_modules/@triple-h/chatbot/src/**/*.{ts,tsx}";
```

Tailwind v3 — add the same path to `content` in `tailwind.config.js`.

### 4. Write your agent config

`src/chatbot.config.ts` — see [`examples/asset.config.example.ts`](./examples/asset.config.example.ts) for the template. Required fields: `agentId`, `agentName`, `intents[]`, `theme`, `endpoints` (or fall back to a shared orchestrator).

### 5. Create the mount component

`src/components/AgentChatbotMount.tsx`:

```tsx
"use client";
import { ChatbotOverlay } from "@triple-h/chatbot";
import { useRouter } from "next/navigation";
import { agentConfig } from "@/chatbot.config";

export default function AgentChatbotMount() {
  const router = useRouter();
  return (
    <ChatbotOverlay
      config={agentConfig}
      onAction={(action) => {
        if (action.type === "navigate") router.push(action.path);
      }}
    />
  );
}
```

### 6. Mount it in the root layout

`src/app/layout.tsx` — add `<AgentChatbotMount />` next to children. **Do not wrap with `dynamic({ssr:false})` on Next 16** (deprecated for server components — the component already has `"use client"`).

### 7. Backend endpoints (per-agent)

The module sends config inline with every request, so the backend has zero agent-specific code. Implement the 8 endpoints documented in [`CHANGELOG.md`](./CHANGELOG.md), or point the config at the shared VIP orchestrator.

---

## Path 2 — Non-React host (Meeting Agent / Flask / Jinja)

The Meeting Agent is FastAPI + Jinja2 + vanilla JS — the React module won't drop in directly. Two viable adapters:

### Option A — iframe embed (fastest)

1. Deploy a tiny Next.js shell that mounts `<ChatbotOverlay>` (single page, transparent background).
2. Embed it in `base.html`:

```html
<iframe
  src="https://meeting-chatbot.your-domain.app/embed"
  style="position:fixed;bottom:24px;right:24px;width:400px;height:600px;border:0;background:transparent;z-index:9999"
  allow="microphone; camera"
></iframe>
```

3. Use `postMessage` for the host ↔ chatbot bridge (navigation, page context).

**Pros:** zero build changes to Meeting Agent. **Cons:** separate deployment, microphone permission scoped to iframe origin.

### Option B — Web Component build (cleanest, more work)

Out of scope for v1.0. Tracked on the [v1.3 roadmap](./README.md#roadmap) (Slack/Teams/Discord adapters share this work).

---

## v1.1+ — Streaming + multi-agent backends (OpenClaw / OpenAI / orchestrator)

When the host has its own production backend with **streaming SSE** and/or
**multi-agent routing** (e.g. Asset Agent's OpenClaw → 16 domain agents),
configure the module to fit that backend instead of running its own.

### Example — OpenClaw Gateway (Asset Agent pattern)

```ts
export const assetConfig: AgentConfig = {
  agentId: "asset",
  apiBase: "/api",
  identity: { /* ... */ },
  intents: [/* ... */],
  knowledge: [/* ... */],

  // Streaming via the existing /api/chat route — protocol matches OpenAI SSE
  streaming: {
    protocol: "openai-stream",
    endpoint: "/api/chat",
    // Reshape module's TalkRequest into the existing route's expected body
    bodyBuilder: (req) => ({
      agentId: req.targetAgentId || "portfolio-orchestrator",
      messages: [
        ...(req.history || []).map(t => ({ role: t.role, content: t.text })),
        { role: "user", content: req.query },
      ],
      forceOpenClaw: false,  // route through lightweight backend by default
    }),
  },

  // 16 domain agents declared — backend classifier picks the right one
  subAgents: [
    { id: "portfolio-orchestrator", name: "Portfolio", description: "Overall asset overview" },
    { id: "lease-agent",            name: "Lease",     description: "Rent + tenants" },
    { id: "legal-agent",            name: "Legal",     description: "Contracts + compliance" },
    { id: "equity-investment-agent", name: "Equity",   description: "Stocks + funds" },
    // ... 12 more
  ],
  subAgentRouting: "auto",

  // Forward auth bearer to the backend, just like the old hook did
  authHeaders: () => {
    const token = getAuthToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  },
};
```

### What this preserves vs. v1.0 single-shot

| v1.0 single-shot | v1.1 streaming + routing |
|---|---|
| Wait for full reply, then render | Tokens appear word-by-word |
| One backend per agent | N backends per agent (orchestrator pattern) |
| Module owns wire format | Bring your own (`bodyBuilder`, `tokenExtractor`) |
| Auth via `config.authHeaders` | Same — unchanged |

### When `bodyBuilder` is required

The module sends `{query, language, agentId, intents, history, currentPath, privacy, subAgents, ...}` by default. Use `bodyBuilder` when your backend expects a different shape — e.g. OpenAI chat completions wants `{model, messages, stream:true}`.

### When `tokenExtractor` is required

Only when `protocol: "json"` — for fully custom wire formats. The two built-in protocols (`"openai-stream"`, `"sse"`) parse common formats automatically.

---

## Privacy / HIPAA hosts

Set `config.privacy.disableSelfImprove = true` and provide regex `redactPatterns`. The module ships these inline with every backend request, so no shared infra is needed.

```ts
privacy: {
  logQueries: false,
  logReplies: false,
  redactPatterns: ["\\d{3}-\\d{2}-\\d{4}"],
  dropAfterDays: 30,
  disableSelfImprove: true,
}
```

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Module not found: @triple-h/chatbot` on Windows + Turbopack | Pin `next dev --webpack`. Turbopack does not yet support Windows `file:` deps. |
| Chatbot styles don't apply on Tailwind v4 | Add `@source` directive pointing at the package's `src/`. |
| Build error `att.kind` | You're on a pre-1.0.0 build. Pull v1.0.0+. |
| Voice silently fails on Bluetooth headsets | This module already uses MediaRecorder + server transcription (Chrome SpeechRecognition is unreliable on Jabra/AirPods). Verify mic permission. |
| `dynamic({ssr:false})` error on Next 16 | Remove the wrapper — the component is already a client component. |

---

## Version policy

- v1.x — backward-compatible additions only.
- v1.1 added `streaming`, `subAgents`, `subAgentRouting` (all optional). v1.0 configs work unchanged.
- The package exports `MODULE_VERSION`. Backend exposes `GET /chatbot/version`. Compare on mount and warn on MAJOR mismatch. See [`CHANGELOG.md`](./CHANGELOG.md) for the stable API contract.
