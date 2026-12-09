/**
 * Design tokens for the chat UI. Every colour the components use comes from a CSS custom property on the panel's root
 * element (`--thcb-*`), so a theme never leaks into, or depends on, the host page. Hosts can:
 *   - pick `mode`: "light", "dark" or "auto" (follows the user's system setting);
 *   - override any token for light and/or dark (`tokens`, `darkTokens`);
 *   - keep using the 2.x shortcuts `primaryColor`, `radius` and `fontFamily`.
 */
import { useEffect, useState, type CSSProperties } from "react";

export interface ChatTokens {
  bg: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  textMuted: string;
  border: string;
  primary: string;
  onPrimary: string;
  danger: string;
  warning: string;
  warningBg: string;
  success: string;
  successBg: string;
  focus: string;
  codeBg: string;
  codeText: string;
  overlay: string;
  shadow: string;
}

export interface ChatTheme {
  primaryColor?: string;
  radius?: number;
  fontFamily?: string;
  /** "light" (default), "dark", or "auto" (follows prefers-color-scheme). */
  mode?: "light" | "dark" | "auto";
  /** Overrides for the light palette (and for dark too, unless darkTokens is given). */
  tokens?: Partial<ChatTokens>;
  /** Overrides for the dark palette. */
  darkTokens?: Partial<ChatTokens>;
  /** Base font size in px (default 14). */
  fontSize?: number;
}

export const LIGHT_TOKENS: ChatTokens = {
  bg: "#FFFFFF",
  surface: "#F7F8FA",
  surfaceAlt: "#EEF1F5",
  text: "#1A1D23",
  textMuted: "#5B6270",
  border: "#E6E8EC",
  primary: "#2F6FEB",
  onPrimary: "#FFFFFF",
  danger: "#B42318",
  warning: "#8A5300",
  warningBg: "#FFF8EC",
  success: "#1F7A44",
  successBg: "#EFFAF3",
  focus: "#1D4ED8",
  codeBg: "#F2F4F7",
  codeText: "#1A1D23",
  overlay: "rgba(26,29,35,.35)",
  shadow: "0 8px 30px rgba(0,0,0,.12)",
};

export const DARK_TOKENS: ChatTokens = {
  bg: "#15171C",
  surface: "#1E2128",
  surfaceAlt: "#272B34",
  text: "#E8EAEE",
  textMuted: "#A3AAB8",
  border: "#343946",
  primary: "#5B8DEF",
  onPrimary: "#0B0D12",
  danger: "#F97066",
  warning: "#F5B546",
  warningBg: "#2B2214",
  success: "#4ADE80",
  successBg: "#13261A",
  focus: "#93B4FF",
  codeBg: "#0F1115",
  codeText: "#E8EAEE",
  overlay: "rgba(0,0,0,.55)",
  shadow: "0 8px 30px rgba(0,0,0,.5)",
};

/** True while the user's system prefers dark colours (only watched when mode is "auto"). */
export function usePrefersDark(enabled: boolean): boolean {
  const query = "(prefers-color-scheme: dark)";
  const get = () => enabled && typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [dark, setDark] = useState(get);
  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof window.matchMedia !== "function") return setDark(false);
    const mq = window.matchMedia(query);
    const on = () => setDark(mq.matches);
    on();
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, [enabled]);
  return dark;
}

/** The resolved palette for a theme and mode. */
export function resolveTokens(theme: ChatTheme | undefined, dark: boolean): ChatTokens {
  const base = dark ? DARK_TOKENS : LIGHT_TOKENS;
  const over = dark ? (theme?.darkTokens ?? theme?.tokens) : theme?.tokens;
  const primary = theme?.primaryColor && !(dark && theme.darkTokens?.primary) ? { primary: theme.primaryColor } : {};
  return { ...base, ...primary, ...over };
}

/** CSS custom properties for the panel root. */
export function tokenStyle(t: ChatTokens, theme?: ChatTheme): CSSProperties {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(t)) vars[`--thcb-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`] = v;
  vars["--thcb-radius"] = `${theme?.radius ?? 12}px`;
  vars["--thcb-font"] = theme?.fontFamily ?? "system-ui, -apple-system, 'Segoe UI', 'Noto Sans KR', 'Malgun Gothic', sans-serif";
  vars["--thcb-font-size"] = `${theme?.fontSize ?? 14}px`;
  return vars as CSSProperties;
}

/**
 * Styles scoped to `.thcb-root` (the panel) and `.thcb-widget` (the floating launcher). Rendered once per panel in a
 * <style> element, so it also works inside the embed's Shadow DOM. No selector reaches outside the panel.
 */
export const SCOPED_CSS = `
.thcb-root{container-type:inline-size;background:var(--thcb-bg);color:var(--thcb-text);font-family:var(--thcb-font);font-size:var(--thcb-font-size);line-height:1.45;box-sizing:border-box}
.thcb-root *,.thcb-root *::before,.thcb-root *::after{box-sizing:border-box}
.thcb-root :focus-visible{outline:2px solid var(--thcb-focus);outline-offset:2px;border-radius:4px}
.thcb-root button{font:inherit;color:inherit;cursor:pointer}
.thcb-root button:disabled{cursor:not-allowed;opacity:.55}
.thcb-root input,.thcb-root textarea{font:inherit;color:var(--thcb-text);background:var(--thcb-bg);border:1px solid var(--thcb-border);border-radius:8px}
.thcb-btn{background:transparent;border:1px solid var(--thcb-border);border-radius:8px;padding:4px 10px;font-size:12px}
.thcb-btn:hover:not(:disabled){background:var(--thcb-surface)}
.thcb-btn-primary{background:var(--thcb-primary);color:var(--thcb-on-primary)!important;border:none;border-radius:8px;padding:8px 14px;font-weight:600}
.thcb-btn-danger{background:var(--thcb-danger);color:#fff!important;border:none;border-radius:8px;padding:8px 14px;font-weight:600}
.thcb-link{background:none;border:none;padding:0;text-decoration:underline;text-underline-offset:2px}
.thcb-chip{background:var(--thcb-bg);border:1px solid var(--thcb-border);border-radius:999px;padding:4px 10px;font-size:12px}
.thcb-muted{color:var(--thcb-text-muted)}
.thcb-bubble{max-width:85%;overflow-wrap:anywhere;padding:8px 12px;border-radius:12px}
.thcb-bubble-user{background:var(--thcb-primary);color:var(--thcb-on-primary);white-space:pre-wrap}
.thcb-bubble-assistant{background:var(--thcb-surface);border:1px solid var(--thcb-border)}
.thcb-msg-tools{display:flex;gap:6px;flex-wrap:wrap;font-size:12px}
.thcb-msg-tools .thcb-btn{padding:2px 8px}
.thcb-notice{border:1px solid var(--thcb-warning);border-radius:8px;padding:6px 10px;background:var(--thcb-warning-bg);font-size:12px}
.thcb-ok{border:1px solid var(--thcb-success);border-radius:8px;padding:6px 10px;background:var(--thcb-success-bg);font-size:12px}
.thcb-error{color:var(--thcb-danger)}
.thcb-menu{position:absolute;right:0;top:calc(100% + 4px);z-index:3;background:var(--thcb-bg);border:1px solid var(--thcb-border);border-radius:8px;padding:6px;width:240px;box-shadow:var(--thcb-shadow);display:flex;flex-direction:column;gap:4px}
.thcb-menu-item{background:none;border:none;text-align:left;padding:6px 8px;border-radius:6px;font-size:13px}
.thcb-menu-item:hover{background:var(--thcb-surface)}
.thcb-md>:first-child{margin-top:0}.thcb-md>:last-child{margin-bottom:0}
.thcb-md p{margin:0 0 .6em}
.thcb-md ul,.thcb-md ol{margin:0 0 .6em;padding-left:1.4em}
.thcb-md li+li{margin-top:.15em}
.thcb-md blockquote{margin:0 0 .6em;padding:.1em .8em;border-left:3px solid var(--thcb-border);color:var(--thcb-text-muted)}
.thcb-md hr{border:none;border-top:1px solid var(--thcb-border);margin:.8em 0}
.thcb-md a{color:var(--thcb-primary)}
.thcb-h{margin:.4em 0 .4em;line-height:1.3}
.thcb-h1{font-size:1.25em}.thcb-h2{font-size:1.15em}.thcb-h3,.thcb-h4,.thcb-h5,.thcb-h6{font-size:1.05em}
.thcb-code{background:var(--thcb-code-bg);color:var(--thcb-code-text);border-radius:4px;padding:.05em .35em;font-family:ui-monospace,SFMono-Regular,Consolas,'D2Coding',monospace;font-size:.92em}
.thcb-codeblock{margin:0 0 .6em;border:1px solid var(--thcb-border);border-radius:8px;overflow:hidden;background:var(--thcb-code-bg)}
.thcb-codeblock-bar{display:flex;align-items:center;gap:8px;padding:4px 8px;font-size:11px;border-bottom:1px solid var(--thcb-border);color:var(--thcb-text-muted)}
.thcb-pre{margin:0;padding:10px;overflow:auto;max-height:420px;font-family:ui-monospace,SFMono-Regular,Consolas,'D2Coding',monospace;font-size:12.5px;line-height:1.5;color:var(--thcb-code-text);white-space:pre;tab-size:2}
.thcb-table-wrap{overflow:auto;margin:0 0 .6em;max-width:100%}
.thcb-table{border-collapse:collapse;font-size:.95em}
.thcb-table th,.thcb-table td{border:1px solid var(--thcb-border);padding:4px 8px;vertical-align:top}
.thcb-table th{background:var(--thcb-surface-alt);font-weight:600}
.thcb-cite{font-size:.75em;line-height:0;color:var(--thcb-primary);margin:0 1px}
.thcb-cite-unknown{color:var(--thcb-danger,#B42318);text-decoration:underline dotted}
.thcb-chip-warn{border-style:dashed}
.thcb-img-blocked{display:inline-block;border:1px dashed var(--thcb-border);border-radius:6px;padding:2px 6px;font-size:12px;color:var(--thcb-text-muted)}
.thcb-cursor::after{content:"▍";animation:thcb-blink 1s steps(2) infinite;margin-left:1px}
@keyframes thcb-blink{50%{opacity:0}}
.thcb-voice-btn{min-width:44px;min-height:44px}
.thcb-rec{display:inline-flex;align-items:center;gap:6px}
.thcb-rec-dot{width:10px;height:10px;border-radius:50%;background:var(--thcb-danger,#B42318);animation:thcb-pulse 1.2s ease-in-out infinite}
@keyframes thcb-pulse{50%{opacity:.35}}
.thcb-btn[aria-disabled="true"]{opacity:.55}
.thcb-body{display:flex;flex:1;min-height:0}
.thcb-side{width:260px;flex:none;border-right:1px solid var(--thcb-border);display:flex;flex-direction:column;min-height:0;background:var(--thcb-surface)}
.thcb-main{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}
.thcb-drawer{position:absolute;inset:0;z-index:5;display:flex}
.thcb-drawer>.thcb-side{width:min(320px,85%);box-shadow:var(--thcb-shadow)}
.thcb-drawer-backdrop{flex:1;background:var(--thcb-overlay);border:none}
.thcb-conv{display:flex;align-items:center;gap:4px;padding:6px 8px;border-radius:8px}
.thcb-conv[aria-current="true"]{background:var(--thcb-surface-alt);font-weight:600}
.thcb-conv-open{flex:1;min-width:0;text-align:left;background:none;border:none;padding:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@container (max-width: 719px){.thcb-root[data-layout="fullpage"] .thcb-body>.thcb-side{display:none}}
@container (min-width: 720px){.thcb-root[data-layout="fullpage"] [data-testid="chatbot-conversations-toggle"]{display:none}}
@container (max-width: 380px){.thcb-hide-narrow{display:none}.thcb-bubble{max-width:95%}}
.thcb-widget-panel{width:min(var(--thcb-w),calc(100vw - 40px));height:min(var(--thcb-h),calc(100vh - 100px));margin-bottom:12px}
@media (max-width: 480px){.thcb-widget[data-open="true"]{inset:0!important}.thcb-widget-panel{width:100vw;height:100dvh;margin:0;border-radius:0!important}}
@media (prefers-reduced-motion: reduce){.thcb-root *,.thcb-widget *{animation:none!important;transition:none!important;scroll-behavior:auto!important}.thcb-cursor::after{animation:none}}
`;
