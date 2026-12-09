import { useState, type CSSProperties } from "react";
import { ChatPanel, type ChatPanelProps } from "./ChatPanel.js";
import { SCOPED_CSS } from "./theme.js";

export interface ChatWidgetProps extends ChatPanelProps {
  /** Corner of the launcher button (default bottom-right). */
  position?: "bottom-right" | "bottom-left";
  /** Start open (default false). */
  defaultOpen?: boolean;
  width?: number;
  height?: number;
  launcherLabel?: string;
}

/** Floating launcher button + ChatPanel. The 2.x replacement for the legacy ChatbotOverlay. */
export function ChatWidget({ position = "bottom-right", defaultOpen = false, width = 400, height = 600, launcherLabel, ...panel }: ChatWidgetProps) {
  const [open, setOpen] = useState(defaultOpen);
  const side: CSSProperties = position === "bottom-left" ? { left: 20 } : { right: 20 };
  const primary = panel.theme?.primaryColor ?? panel.theme?.tokens?.primary ?? "#2F6FEB";
  const ko = panel.language === "ko";
  const label = launcherLabel ?? (ko ? "챗봇 열기" : "Open chat");
  // on narrow screens (<= 480px) the open panel fills the screen (see SCOPED_CSS .thcb-widget)
  return (
    <div className="thcb-widget" data-open={open} style={{ position: "fixed", bottom: 20, zIndex: 2147483000, ...side }}>
      {open && <style>{SCOPED_CSS}</style>}
      {open && (
        <ChatPanel
          {...panel}
          className={["thcb-widget-panel", panel.className].filter(Boolean).join(" ")}
          style={{ ["--thcb-w" as string]: `${width}px`, ["--thcb-h" as string]: `${height}px`, boxShadow: "var(--thcb-shadow)", ...panel.style }}
          headerExtra={
            <>
              {panel.headerExtra}
              <button type="button" data-testid="chatbot-close" aria-label={ko ? "닫기" : "Close"} onClick={() => setOpen(false)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 18 }}>
                ×
              </button>
            </>
          }
        />
      )}
      {!open && (
        <button
          type="button"
          data-testid="chatbot-launcher"
          aria-label={label}
          title={label}
          onClick={() => setOpen(true)}
          style={{ width: 56, height: 56, borderRadius: "50%", border: "none", background: primary, color: "#fff", fontSize: 24, cursor: "pointer", boxShadow: "0 4px 16px rgba(0,0,0,.2)", float: position === "bottom-left" ? "left" : "right" }}
        >
          💬
        </button>
      )}
    </div>
  );
}
