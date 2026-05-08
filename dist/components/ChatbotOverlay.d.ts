import type { AgentConfig, ActionDefinition } from "../types";
/** Map of UI command name → handler. Host app registers any commands its UI supports. */
export type CommandMap = Record<string, (params?: Record<string, unknown>) => void | Promise<void>>;
interface Props {
    config: AgentConfig;
    /** Auto-speak the assistant's reply via SpeechSynthesis (default true) */
    speakReplies?: boolean;
    /** Called when the engine returns an action (host app handles navigation) */
    onAction?: (action: ActionDefinition) => void;
    /**
     * UI command handlers. Chatbot calls these when LLM picks a ui_command intent.
     * Built-in commands ("scroll_top", "refresh", "go_back", "close_chatbot")
     * are provided automatically — host app can override or add more.
     */
    commands?: CommandMap;
    /** Override default 480x640 panel position */
    className?: string;
}
export declare function ChatbotOverlay({ config, speakReplies, onAction, commands, className }: Props): import("react/jsx-runtime").JSX.Element;
export {};
