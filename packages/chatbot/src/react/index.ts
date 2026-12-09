/** @triple-h/chatbot/react — reusable React components for the v2 protocol. Requires react >= 18 as a peer. */
export { ChatPanel, CopyButton, type ChatComponents, type ChatPanelProps, type ChatTheme, type ChatTokens, type CommandHandlers } from "./ChatPanel.js";
export { ChatWidget, type ChatWidgetProps } from "./ChatWidget.js";
export { ConversationList, useConversations, type ConversationListProps, type UseConversations } from "./ConversationList.js";
export { Markdown, parseMarkdown, plainText, safeHref, type MarkdownProps } from "./markdown.js";
export { copyText } from "./clipboard.js";
export { DARK_TOKENS, LIGHT_TOKENS, resolveTokens } from "./theme.js";
export { TEXT as CHAT_TEXT, type ChatText } from "./strings.js";
export { MicButton, ReadAloudButton, VoiceBar, useVoice, type Voice, type VoiceOptions, type VoicePhase } from "./voice.js";
export { useChat, type BranchOutcome, type ChatTurn, type DeleteResult, type NoticeKind, type UseChat, type UseChatOptions } from "./useChat.js";
