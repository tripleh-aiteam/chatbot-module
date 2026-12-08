// A FICTIONAL host React app. It uses only the public entry points of the installed package.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChatPanel, ChatWidget, type ChatTheme } from "@triple-h/chatbot/react";
import type { ChatAction } from "@triple-h/chatbot/protocol";
import type { TokenProvider } from "@triple-h/chatbot/client";

const API = import.meta.env.VITE_CHATBOT_API_URL ?? "http://127.0.0.1:4511";
const IDP = import.meta.env.VITE_HOST_IDP_URL ?? "http://127.0.0.1:4513";
const PROJECT = "external-demo";

// The host app's own sign-in decides who the user is; here a FICTIONAL sign-in service plays that part.
const tokenFor =
  (user: string): TokenProvider =>
  async () => {
    const r = await fetch(`${IDP}/token?user=${encodeURIComponent(user)}`);
    return r.ok ? ((await r.json()) as { token: string }).token : null;
  };

const theme: ChatTheme = { primaryColor: "#0F766E", radius: 4, fontFamily: "Georgia, 'Times New Roman', serif" };

function App() {
  const [route, setRoute] = useState("/");
  const [refreshes, setRefreshes] = useState(0);
  const onAction = (a: ChatAction) => {
    if (a.type === "navigate" && !a.external) {
      setRoute(a.to); // the host's router handles internal navigation
      return true;
    }
    return false;
  };
  const commands = { refresh_dashboard: () => setRefreshes((n) => n + 1) };

  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(320px, 440px)", gap: 16, padding: 16, height: "100vh", boxSizing: "border-box" }}>
      <main>
        <h1>Example host (React, fictional)</h1>
        <p>
          Route: <code data-testid="host-route">{route}</code> · Dashboard refreshes: <span data-testid="host-refreshes">{refreshes}</span>
        </p>
        <p>Signed in (fictional) as alice. The widget in the bottom-left corner is a second, independent chat.</p>
      </main>
      <section data-testid="host-panel" style={{ minHeight: 0, display: "flex" }}>
        <ChatPanel
          baseUrl={API}
          projectId={PROJECT}
          getToken={tokenFor("alice")}
          title="Panel (custom theme)"
          theme={theme}
          onAction={onAction}
          commands={commands}
          style={{ flex: 1 }}
        />
      </section>
      <ChatWidget baseUrl={API} projectId={PROJECT} getToken={tokenFor("alice")} title="Widget" position="bottom-left" persistConversation={false} launcherLabel="Open help chat" />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
