import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChatClient, type HealthResponse } from "@triple-h/chatbot/client";
import { ChatPanel } from "@triple-h/chatbot/react";

/** Set by `npm run dev` to the API's actual URL; falls back to the preferred port. */
const API_URL: string = import.meta.env.VITE_CHATBOT_API_URL || "http://127.0.0.1:4311";
const USER_ID = "showcase-user";

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState("showcase");
  const [language, setLanguage] = useState<"en" | "ko">("en");

  useEffect(() => {
    new ChatClient({ baseUrl: API_URL, projectId: "showcase" })
      .health()
      .then(setHealth)
      .catch((e: Error) => setHealthError(e.message));
  }, []);

  return (
    <div style={{ fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif", color: "#1A1D23", maxWidth: 1180, margin: "0 auto", padding: 24 }}>
      <header style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 16, marginBottom: 16 }}>
        <h1 style={{ fontSize: 22, margin: 0, flex: 1 }}>Triple H Chatbot — Showcase</h1>
        <label>
          Project{" "}
          <select data-testid="project-select" value={projectId} onChange={(e) => setProjectId(e.target.value)} style={input}>
            {(health?.auth?.demoProjects ?? health?.projects ?? ["showcase"]).map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </label>
        <label>
          Language{" "}
          <select value={language} onChange={(e) => setLanguage(e.target.value as "en" | "ko")} style={input}>
            <option value="en">English</option>
            <option value="ko">한국어</option>
          </select>
        </label>
      </header>

      <StatusBar health={health} error={healthError} />

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 3fr) minmax(0, 2fr)", gap: 20, alignItems: "start" }}>
        <ChatPanel key={`${projectId}-${language}`} baseUrl={API_URL} projectId={projectId} userId={USER_ID} language={language} style={{ height: 620 }} />
        <aside style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <HeadlessDemo projectId={projectId} />
          <Card title="Universal embed">
            <p style={{ margin: 0 }}>
              A plain HTML page that loads one script (no React, no build).{" "}
              <a href={`/embed-demo.html?api=${encodeURIComponent(API_URL)}`} data-testid="embed-link">
                Open the embed demo
              </a>
              . Build the embed first: <code>npm run build -w @triple-h/chatbot</code>.
            </p>
          </Card>
        </aside>
      </div>
    </div>
  );
}

function StatusBar({ health, error }: { health: HealthResponse | null; error: string | null }) {
  if (error)
    return (
      <p role="alert" style={{ ...banner, borderColor: "#D64545" }}>
        The API at {API_URL} is not reachable ({error}). Start everything with <code>npm run dev</code>.
      </p>
    );
  if (!health) return <p style={banner}>Connecting to {API_URL}…</p>;
  const durable = health.persistence.durable;
  return (
    <p data-testid="status-bar" style={{ ...banner, borderColor: durable ? "#1F9D55" : "#C77700" }}>
      API {API_URL} · version {health.version} · protocol v{health.protocol} ·{" "}
      <strong data-testid="persistence-mode">{durable ? "PostgreSQL (durable)" : "MEMORY DEMO: nothing is saved when the API stops"}</strong> ·{" "}
      <span data-testid="auth-mode">
        environment {health.auth?.environment ?? "?"} · these demo projects use an <strong>unverified demo identity</strong> (development only)
      </span>
      {import.meta.env.VITE_DEV_IDP_URL ? (
        <>
          {" "}
          · <a href="/review.html" data-testid="review-link">Security review pages (signed-in fictional users)</a>
        </>
      ) : null}
    </p>
  );
}

/** Uses the framework-independent client directly: no React components, just events. */
function HeadlessDemo({ projectId }: { projectId: string }) {
  const client = useMemo(() => new ChatClient({ baseUrl: API_URL, projectId, userId: `${USER_ID}-headless` }), [projectId]);
  const [question, setQuestion] = useState("help");
  const [log, setLog] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [running, setRunning] = useState(false);
  const abort = useRef<AbortController | null>(null);

  async function run() {
    setRunning(true);
    setLog([]);
    setText("");
    abort.current = new AbortController();
    const add = (line: string) => setLog((l) => [...l, line]);
    try {
      const r = await client.stream(
        { message: question },
        {
          onStart: (d) => add(`start  conversation=${d.conversationId.slice(0, 8)}… provider=${d.provider}`),
          onCitations: (c) => add(`citations  ${c.length}`),
          onToken: (_d, full) => setText(full),
          onAction: (a) => add(`action  ${JSON.stringify(a)}`),
        },
        abort.current.signal,
      );
      add(`done  finish=${r.finishReason} chars=${r.text.length}`);
    } catch (e) {
      add(`error  ${(e as Error).message}`);
    } finally {
      setRunning(false);
    }
  }

  return (
    <Card title="Headless client (@triple-h/chatbot/client)">
      <div style={{ display: "flex", gap: 8 }}>
        <input value={question} onChange={(e) => setQuestion(e.target.value)} style={{ ...input, flex: 1 }} aria-label="Headless question" />
        {running ? (
          <button type="button" onClick={() => abort.current?.abort()} style={input}>
            Stop
          </button>
        ) : (
          <button type="button" onClick={run} style={input} data-testid="headless-run">
            Stream
          </button>
        )}
      </div>
      <pre data-testid="headless-output" style={{ whiteSpace: "pre-wrap", background: "#F7F8FA", padding: 8, borderRadius: 8, minHeight: 60 }}>
        {text}
      </pre>
      <pre data-testid="headless-log" style={{ fontSize: 12, color: "#5B6270", margin: 0, whiteSpace: "pre-wrap" }}>
        {log.join("\n")}
      </pre>
    </Card>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ background: "#fff", border: "1px solid #E6E8EC", borderRadius: 12, padding: 16 }}>
      <h2 style={{ fontSize: 15, margin: "0 0 10px" }}>{title}</h2>
      {children}
    </section>
  );
}

const input: CSSProperties = { font: "inherit", padding: "6px 10px", border: "1px solid #E6E8EC", borderRadius: 8, background: "#fff" };
const banner: CSSProperties = { background: "#fff", border: "1px solid #E6E8EC", borderLeftWidth: 4, borderRadius: 8, padding: "8px 12px", margin: "0 0 16px", fontSize: 14 };
