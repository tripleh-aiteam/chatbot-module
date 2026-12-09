/**
 * Universal browser embed: a single self-contained script (React bundled inside) for pages that are not React apps
 * (Jinja/Flask, Django, plain HTML, other frameworks). It renders inside a Shadow DOM so host styles do not leak in.
 *
 * Auto-mount:
 *   <script src="/chatbot-embed.js" data-base-url="http://127.0.0.1:4311" data-project-id="example-meetings" defer></script>
 *
 * Manual (verified projects need a token callback from YOUR app's sign-in):
 *   const handle = window.TripleHChatbot.mount({ baseUrl, projectId, mode: "panel", target: "#chat",
 *     getToken: async ({ forceRefresh }) => (await fetch("/my-app/chatbot-token" + (forceRefresh ? "?refresh=1" : ""))).text() });
 *   handle.unmount();
 *
 * Auto-mount with tokens: data-token-function="myGetChatbotToken" names a global function with the same signature.
 * Other attributes: data-theme="light|dark|auto", data-layout="inline|fullpage|sidebar" (panel mode), data-language,
 * data-voice="on" (2.9: microphone and read-aloud when the project offers them; the page must be https or localhost,
 * and a page that frames this one needs <iframe allow="microphone">).
 *
 * Only public configuration goes here. Never place server keys or long-lived credentials in a page.
 */
import { createRoot, type Root } from "react-dom/client";
import { ChatPanel } from "../react/ChatPanel.js";
import { ChatWidget } from "../react/ChatWidget.js";
import type { TokenProvider } from "../client/index.js";
import type { ChatTheme } from "../react/theme.js";
import type { ChatAction } from "../protocol/index.js";

export interface EmbedOptions {
  baseUrl: string;
  projectId: string;
  /** Verified projects: returns a short-lived user token from the host app's session. */
  getToken?: TokenProvider;
  /** Called when the session ended (401); the panel shows Reconnect and never re-sends on its own. */
  onAuthRequired?: () => void;
  /** Demo projects only (not authentication). */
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
  /** Show the Conversation menu (export JSON / Markdown, delete). Default true. 2.3+. */
  conversationControls?: boolean;
  /** Receives an export before the browser downloads it; return true to handle it yourself. 2.3+. */
  onExport?: (file: { filename: string; contentType: string; text: string }) => boolean | void;
  /** Full theme (mode light/dark/auto, tokens, radius, font). primaryColor above still works. 2.4+. */
  theme?: ChatTheme;
  /** Panel mode only: "inline" (default), "fullpage" or "sidebar". 2.4+. */
  layout?: "inline" | "fullpage" | "sidebar";
  /** Conversation list (search, open, rename). Default true. 2.4+. */
  conversationList?: boolean;
  /** Copy, Edit and New answer buttons. Default true. 2.4+. */
  messageControls?: boolean;
  /** Return true to load an image in answers. Default: external images are never loaded. 2.4+. */
  allowImage?: (src: string) => boolean;
  /** Voice input and read-aloud when the project offers them. Off by default. 2.9+. */
  voice?: boolean | { autoRead?: boolean; readAloud?: boolean; maxSeconds?: number };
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
  // Inherited host-page styles (font size, colour, letter-spacing, text-transform, line-height…) cross a Shadow DOM
  // boundary; reset them on the shadow host. The page's own rules for the host element itself still win (layout).
  if (!shadow.querySelector("style[data-triple-h-chatbot]")) {
    const reset = document.createElement("style");
    reset.setAttribute("data-triple-h-chatbot", "");
    reset.textContent = ":host{all:initial;display:block}";
    shadow.appendChild(reset);
  }
  const container = document.createElement("div");
  if (mode === "panel") container.style.cssText = "height:100%;display:flex;flex-direction:column";
  shadow.appendChild(container);
  const root: Root = createRoot(container);
  const common = {
    baseUrl: options.baseUrl,
    projectId: options.projectId,
    userId: options.userId,
    getToken: options.getToken,
    onAuthRequired: options.onAuthRequired,
    language: options.language,
    title: options.title,
    theme: options.theme || options.primaryColor ? { ...options.theme, ...(options.primaryColor ? { primaryColor: options.primaryColor } : {}) } : undefined,
    onAction: options.onAction,
    commands: options.commands,
    conversationControls: options.conversationControls,
    onExport: options.onExport,
    conversationList: options.conversationList,
    messageControls: options.messageControls,
    allowImage: options.allowImage,
    voice: options.voice,
  };
  root.render(mode === "panel" ? <ChatPanel {...common} layout={options.layout} style={{ height: "100%" }} /> : <ChatWidget {...common} />);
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
  window.TripleHChatbot = { mount, version: "2.9.0" };
  const script = document.currentScript as HTMLScriptElement | null;
  const baseUrl = script?.dataset.baseUrl;
  const projectId = script?.dataset.projectId;
  if (script && baseUrl && projectId) {
    const go = () =>
      mount({
        baseUrl,
        projectId,
        userId: script.dataset.userId,
        getToken: tokenFunction(script.dataset.tokenFunction),
        language: script.dataset.language === "ko" ? "ko" : undefined,
        mode: script.dataset.mode === "panel" ? "panel" : "widget",
        target: script.dataset.target,
        primaryColor: script.dataset.primaryColor,
        title: script.dataset.title,
        theme: ["light", "dark", "auto"].includes(script.dataset.theme ?? "") ? { mode: script.dataset.theme as "light" | "dark" | "auto" } : undefined,
        layout: ["inline", "fullpage", "sidebar"].includes(script.dataset.layout ?? "") ? (script.dataset.layout as "inline" | "fullpage" | "sidebar") : undefined,
        voice: script.dataset.voice === "on" || script.dataset.voice === "true",
      });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go, { once: true });
    else go();
  }
}

function tokenFunction(name: string | undefined): TokenProvider | undefined {
  if (!name) return undefined;
  return (o) => {
    const fn = (window as unknown as Record<string, unknown>)[name];
    if (typeof fn !== "function") throw new Error(`TripleHChatbot: data-token-function "${name}" is not a global function`);
    return (fn as TokenProvider)(o);
  };
}
