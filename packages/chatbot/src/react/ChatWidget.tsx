import { useState, type CSSProperties } from "react";
import { ChatPanel, type ChatPanelProps } from "./ChatPanel.js";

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
  const primary = panel.theme?.primaryColor ?? "#2F6FEB";
  const label = launcherLabel ?? (panel.language === "ko" ? "챗봇 열기" : "Open chat");
  return (
    <div style={{ position: "fixed", bottom: 20, zIndex: 2147483000, ...side }}>
      {open && (
        <ChatPanel
          {...panel}
          style={{ width: `min(${width}px, calc(100vw - 40px))`, height: `min(${height}px, calc(100vh - 100px))`, marginBottom: 12, boxShadow: "0 8px 30px rgba(0,0,0,.12)", ...panel.style }}
          headerExtra={
            <button type="button" data-testid="chatbot-close" aria-label="Close" onClick={() => setOpen(false)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 18 }}>
              ×
            </button>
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
