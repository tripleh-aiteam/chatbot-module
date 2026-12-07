/**
 * Universal browser embed: a single self-contained script (React bundled inside) for pages that are not React apps
 * (Jinja/Flask, Django, plain HTML, other frameworks). It renders inside a Shadow DOM so host styles do not leak in.
 *
 * Auto-mount:
 *   <script src="/chatbot-embed.js" data-base-url="http://127.0.0.1:4311" data-project-id="meeting-agent" defer></script>
 *
 * Manual:
 *   const handle = window.TripleHChatbot.mount({ baseUrl, projectId, mode: "panel", target: "#chat" });
 *   handle.unmount();
 *
 * Only public configuration goes here. Never place server keys in a page.
 */
import { createRoot, type Root } from "react-dom/client";
import { ChatPanel } from "../react/ChatPanel.js";
import { ChatWidget } from "../react/ChatWidget.js";
import type { ChatAction } from "../protocol/index.js";

export interface EmbedOptions {
  baseUrl: string;
  projectId: string;
  userId?: string;
  language?: "en" | "ko";
  /** "widget" = floating launcher (default); "panel" = fills `target`. */
  mode?: "widget" | "panel";
  /** Element or CSS selector. Required for "panel"; for "widget" defaults to a new element on <body>. */
  target?: string | HTMLElement;
  primaryColor?: string;
  title?: string;
  /** Called on action button clicks; return true when handled (otherwise the safe default runs). */
  onAction?: (action: ChatAction) => boolean | void;
  commands?: Record<string, (params?: Record<string, unknown>) => void>;
}

export interface EmbedHandle {
  unmount: () => void;
}

export function mount(options: EmbedOptions): EmbedHandle {
  if (!options?.baseUrl || !options?.projectId) throw new Error("TripleHChatbot.mount: baseUrl and projectId are required");
  const mode = options.mode ?? "widget";
  let host: HTMLElement | null =
    typeof options.target === "string" ? document.querySelector<HTMLElement>(options.target) : options.target ?? null;
  let created = false;
  if (!host) {
    if (mode === "panel") throw new Error("TripleHChatbot.mount: target not found for panel mode");
    host = document.createElement("div");
    host.setAttribute("data-triple-h-chatbot", "");
    document.body.appendChild(host);
    created = true;
  }
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  const container = document.createElement("div");
  if (mode === "panel") container.style.cssText = "height:100%;display:flex;flex-direction:column";
  shadow.appendChild(container);
  const root: Root = createRoot(container);
  const common = {
    baseUrl: options.baseUrl,
    projectId: options.projectId,
    userId: options.userId,
    language: options.language,
    title: options.title,
    theme: options.primaryColor ? { primaryColor: options.primaryColor } : undefined,
    onAction: options.onAction,
    commands: options.commands,
  };
  root.render(mode === "panel" ? <ChatPanel {...common} style={{ height: "100%" }} /> : <ChatWidget {...common} />);
  return {
    unmount() {
      root.unmount();
      container.remove();
      if (created) host?.remove();
    },
  };
}

declare global {
  interface Window {
    TripleHChatbot?: { mount: typeof mount; version: string };
  }
}

if (typeof window !== "undefined") {
  window.TripleHChatbot = { mount, version: "2.0.0" };
  const script = document.currentScript as HTMLScriptElement | null;
  const baseUrl = script?.dataset.baseUrl;
  const projectId = script?.dataset.projectId;
  if (script && baseUrl && projectId) {
    const go = () =>
      mount({
        baseUrl,
        projectId,
        userId: script.dataset.userId,
        language: script.dataset.language === "ko" ? "ko" : undefined,
        mode: script.dataset.mode === "panel" ? "panel" : "widget",
        target: script.dataset.target,
        primaryColor: script.dataset.primaryColor,
        title: script.dataset.title,
      });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go, { once: true });
    else go();
  }
}
