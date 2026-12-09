import { useEffect, useRef, useState, type ComponentType, type CSSProperties, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { checkCitations, type AttachmentRef, type ChatAction, type Citation } from "../client/index.js";
import type { ActionRunResult } from "../protocol/index.js";
import { copyText } from "./clipboard.js";
import { ConversationList } from "./ConversationList.js";
import { Markdown } from "./markdown.js";
import { TEXT, type ChatText } from "./strings.js";
import { SCOPED_CSS, resolveTokens, tokenStyle, usePrefersDark, type ChatTheme } from "./theme.js";
import { useChat, type ChatTurn, type UseChatOptions } from "./useChat.js";
import { MicButton, ReadAloudButton, VoiceBar, useVoice, type VoiceOptions } from "./voice.js";

export type { ChatTheme, ChatTokens } from "./theme.js";

export type CommandHandlers = Record<string, (params?: Record<string, unknown>) => void | Promise<void>>;

/**
 * Replaceable parts of the panel. Each receives plain data; none of them may execute generated HTML or script.
 * Defaults: safe Markdown, a code block with a copy button, a collapsible source list, the project greeting.
 */
export interface ChatComponents {
  Markdown?: ComponentType<{ text: string; streaming: boolean }>;
  CodeBlock?: ComponentType<{ lang: string; code: string; open: boolean }>;
  Sources?: ComponentType<{ citations: Citation[]; label: string }>;
  EmptyState?: ComponentType<{ greeting?: string }>;
}

export interface ChatPanelProps extends UseChatOptions {
  /** Title in the header; defaults to the project's name. */
  title?: string;
  language?: "en" | "ko";
  theme?: ChatTheme;
  /**
   * inline (default): a bordered box sized by the host. fullpage: fills the viewport height, with the conversation
   * list as a column on wide screens. sidebar: full height of its container, docked look (no outer radius).
   * For a floating button use ChatWidget.
   */
  layout?: "inline" | "fullpage" | "sidebar";
  /** Show the conversation list (search, open, rename). Default true. */
  conversationList?: boolean;
  /** Copy, Edit (as a new branch) and New answer buttons on messages. Default true. */
  messageControls?: boolean;
  /** Return true to show an image from this address in answers. Default: external images are never loaded. */
  allowImage?: (src: string) => boolean;
  components?: ChatComponents;
  /** Shown before the title (for example the host's logo). Host-supplied, never from model output. */
  logo?: ReactNode;
  /**
   * Called when the user clicks an action button. Return true if you handled it. Unhandled actions get a safe
   * default: internal navigate -> location.assign, external navigate -> new tab (noopener), ui_command -> `commands`.
   * Actions are never run without a click.
   */
  onAction?: (action: ChatAction) => boolean | void;
  commands?: CommandHandlers;
  /** Extra header content, for example a close button. */
  headerExtra?: ReactNode;
  /** Show the Conversation menu (export JSON / Markdown, delete). Default true. */
  conversationControls?: boolean;
  /**
   * Called with an export before the panel downloads it. Return true to handle it yourself (for example to save it
   * through the host app); otherwise the browser downloads the file.
   */
  onExport?: (file: { filename: string; contentType: string; text: string }) => boolean | void;
  /**
   * Voice input and read-aloud (2.9), when the project offers them. Off unless set. A transcript is put in the message
   * box for the user to check and send; it is never sent by itself. Needs a secure page (https or localhost); in an
   * iframe the frame needs allow="microphone".
   */
  voice?: boolean | VoiceOptions;
  style?: CSSProperties;
  className?: string;
}

/** Enter while an input method (Korean, Japanese, …) is composing must not send or save. */
const composing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

const LAYOUT: Record<NonNullable<ChatPanelProps["layout"]>, CSSProperties> = {
  inline: { border: "1px solid var(--thcb-border)", borderRadius: "var(--thcb-radius)", minHeight: 360 },
  fullpage: { height: "100dvh", minHeight: 320, borderRadius: 0, border: "none" },
  sidebar: { height: "100%", minHeight: 320, borderRadius: 0, border: "none", borderLeft: "1px solid var(--thcb-border)" },
};

export function ChatPanel(props: ChatPanelProps) {
  const {
    title,
    language = "en",
    theme,
    layout = "inline",
    conversationList = true,
    messageControls = true,
    allowImage,
    components,
    logo,
    onAction,
    commands,
    headerExtra,
    style,
    className,
    conversationControls = true,
    onExport,
    voice: voiceOption,
    ...chatOptions
  } = props;
  const chat = useChat(chatOptions);
  const t = TEXT[language];
  const prefersDark = usePrefersDark(theme?.mode === "auto");
  const dark = theme?.mode === "dark" || (theme?.mode === "auto" && prefersDark);
  const tokens = resolveTokens(theme, dark);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<AttachmentRef[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [reconnectFailed, setReconnectFailed] = useState(false);
  const [queueFull, setQueueFull] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [exported, setExported] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [editingMsg, setEditingMsg] = useState<{ id: string; text: string } | null>(null);
  const [decision, setDecision] = useState<{ kind: "edit" | "regenerate"; id: string; text?: string; pending: number } | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // actions (2.8): the one waiting for confirmation, the one being checked or run, and per-action outcomes
  const [actionConfirm, setActionConfirm] = useState<{ turnId: string; index: number; action: Extract<ChatAction, { type: "ui_command" }> } | null>(null);
  const [actionBusy, setActionBusy] = useState<Record<string, true>>({});
  const busy = (key: string, on: boolean) => setActionBusy((b) => { const n = { ...b }; if (on) n[key] = true; else delete n[key]; return n; });
  const [actionNotes, setActionNotes] = useState<Record<string, { kind: "ok" | "error"; text: string }>>({});
  const actionCancelRef = useRef<HTMLButtonElement>(null);
  const voice = useVoice({
    client: chat.client,
    info: chat.project?.features.voice,
    option: voiceOption,
    language,
    sessionKey: `${chatOptions.projectId}|${chatOptions.userId ?? ""}|${chat.conversationId ?? ""}`,
    authRequired: chat.authRequired,
    turns: chat.turns,
    generating: chat.busy,
    t,
    // into the message box only: the user checks it and presses Send
    onTranscript: (text) => {
      setInput((cur) => (cur.trim() ? `${cur.trimEnd()} ${text}` : text));
      inputRef.current?.focus();
    },
  });

  // a different conversation (New chat, a branch, deletion elsewhere) closes menus, dialogs and edits
  useEffect(() => {
    setMenuOpen(false);
    setActionConfirm(null);
    setActionNotes({});
    setConfirming(false);
    setExported(null);
    setRenaming(null);
    setEditingMsg(null);
    setDecision(null);
  }, [chat.conversationId]);
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
  }, [confirming]);
  useEffect(() => {
    if (actionConfirm) actionCancelRef.current?.focus();
  }, [actionConfirm]);

  async function doExport(format: "json" | "markdown") {
    setMenuOpen(false);
    setExported(null);
    const file = await chat.exportConversation(format);
    if (!file) return;
    if (onExport?.(file) !== true) download(file);
    setExported(file.filename);
  }

  async function doDelete() {
    const r = await chat.deleteConversation();
    if (r !== "failed") setConfirming(false);
  }

  // A message refused because the session ended goes back into the input: the user decides whether to send it again.
  useEffect(() => {
    if (chat.unsentText !== null) {
      setInput((cur) => cur || chat.unsentText!);
      chat.takeUnsent();
    }
  }, [chat.unsentText, chat.takeUnsent]);

  async function reconnect() {
    setReconnectFailed(!(await chat.reconnect()));
  }

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.turns]);

  // While an answer is generated, Enter/Send adds the message to the server's queue (answered after, in order).
  function submit(e?: FormEvent) {
    e?.preventDefault();
    const text = input;
    const files = pending;
    if (!text.trim() && !files.length) return;
    if (chat.authRequired) return;
    if ((chat.busy || chat.queue.length || chat.queueState !== "idle") && chat.queue.length >= chat.queueLimit) return setQueueFull(true);
    setQueueFull(false);
    setInput("");
    setPending([]);
    void chat.send(text, files).then((r) => {
      if (r === "full") {
        setQueueFull(true);
        setInput((cur) => cur || text);
      }
    });
  }

  function sendChip(text: string) {
    void chat.send(text).then((r) => setQueueFull(r === "full"));
  }

  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  async function saveEdit() {
    if (!editing) return;
    await chat.editQueued(editing.id, editing.text);
    setEditing(null);
  }

  /** Edit or New answer: both create a branch; a decision about waiting messages is asked for, never assumed. */
  async function branch(kind: "edit" | "regenerate", id: string, text?: string, sourcePending?: "keep" | "cancel") {
    const r = kind === "edit" ? await chat.editMessage(id, text ?? "", { sourcePending }) : await chat.regenerate(id, { sourcePending });
    if (r.status === "needs_decision") return setDecision({ kind, id, text, pending: r.pending });
    setDecision(null);
    if (r.status !== "failed") {
      setEditingMsg(null);
      inputRef.current?.focus();
    }
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    setUploadError(null);
    try {
      const ref = await chat.upload(file);
      setPending((p) => [...p, ref]);
    } catch (e) {
      setUploadError((e as { code?: string }).code === "type_mismatch" ? t.typeMismatch : (e as Error).message);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function runAction(action: ChatAction) {
    if (onAction?.(action) === true) return;
    if (action.type === "navigate") {
      if (action.external) window.open(action.to, "_blank", "noopener,noreferrer");
      else window.location.assign(action.to);
    } else if (action.type === "ui_command") {
      void commands?.[action.command]?.(action.params);
    } else if (action.type === "suggest_replies") {
      /* rendered as buttons; nothing to do */
    }
  }

  const noteRun = (key: string, r: ActionRunResult) =>
    setActionNotes((n) => ({
      ...n,
      [key]: { kind: r.status === "done" ? "ok" : "error", text: `${r.alreadyRun ? `${t.actionAlreadyRun} ` : ""}${r.status === "done" ? (r.message ?? t.actionDone) : (r.error?.message ?? t.actionFailed)}` },
    }));

  /**
   * A click on an offered action (2.8): the server re-checks it for this user now (also for answers restored from
   * history), then the user confirms the exact details when the tool asks for it, then it runs: in this page, or on
   * the server for server tools. A server older than 2.8 has no check route; then page actions run as before and
   * server tools are refused.
   */
  async function clickAction(turnId: string, index: number, offered: ChatAction) {
    const key = `${turnId}:${index}`;
    if (actionBusy[key]) return;
    let action = offered;
    const cid = chat.conversationId;
    if (cid) {
      busy(key, true);
      try {
        const check = await chat.client.checkAction(cid, turnId, index, language);
        action = check.action;
        if (check.run) {
          noteRun(key, check.run);
          return;
        }
      } catch (e) {
        const err = e as { status?: number; code?: string };
        const oldServer = err.status === 404 && !["conversation_not_found", "message_not_found", "action_not_found"].includes(err.code ?? "");
        if (!oldServer || (offered.type === "ui_command" && offered.run === "server")) {
          setActionNotes((n) => ({ ...n, [key]: { kind: "error", text: err.status === 403 ? t.actionNotAllowed : t.actionCheckFailed } }));
          return;
        }
      } finally {
        busy(key, false);
      }
    }
    if (action.type === "ui_command" && action.confirm) {
      setActionConfirm({ turnId, index, action });
      return;
    }
    await executeAction(turnId, index, action, false);
  }

  async function executeAction(turnId: string, index: number, action: ChatAction, confirmed: boolean) {
    const key = `${turnId}:${index}`;
    if (action.type === "ui_command" && action.run === "server") {
      const cid = chat.conversationId;
      if (!cid) return;
      busy(key, true);
      try {
        noteRun(key, await chat.client.runAction(cid, turnId, index, { confirmed }));
      } catch (e) {
        const err = e as { status?: number; message?: string };
        setActionNotes((n) => ({ ...n, [key]: { kind: "error", text: err.status === 403 ? t.actionNotAllowed : (err.message ?? t.actionFailed) } }));
      } finally {
        busy(key, false);
      }
      return;
    }
    runAction(action);
  }

  async function openConversation(id: string) {
    setListOpen(false);
    await chat.openConversation(id);
  }

  const persistence = chat.project?.features.persistence;
  const greeting = chat.project?.greeting?.[language] ?? chat.project?.greeting?.en;
  const origin = chat.conversation?.branchedFrom;
  const listRefresh = `${chat.conversationId}|${chat.turns.length}|${chat.conversation?.title ?? ""}`;
  const canBranch = messageControls && !chat.authRequired && !chat.branching && !!chat.conversationId;
  const showColumn = conversationList && layout === "fullpage";

  const list = (onClose?: () => void) => (
    <ConversationList client={chat.client} currentId={chat.conversationId} onOpen={(id) => void openConversation(id)} language={language} refreshKey={listRefresh} onClose={onClose} />
  );

  return (
    <section
      className={["thcb-root", className].filter(Boolean).join(" ")}
      aria-label={title ?? chat.project?.name ?? "Chatbot"}
      data-testid="chatbot-panel"
      data-layout={layout}
      data-theme={dark ? "dark" : "light"}
      lang={language}
      style={{ display: "flex", flexDirection: "column", overflow: "hidden", position: "relative", ...tokenStyle(tokens, theme), ...LAYOUT[layout], ...style }}
    >
      <style>{SCOPED_CSS}</style>
      <header style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderBottom: "1px solid var(--thcb-border)", flexWrap: "wrap" }}>
        {conversationList && (
          <button
            type="button"
            className="thcb-btn"
            data-testid="chatbot-conversations-toggle"
            aria-label={t.conversations}
            title={t.conversations}
            aria-expanded={listOpen}
            onClick={() => setListOpen((o) => !o)}
          >
            ☰
          </button>
        )}
        {logo}
        <div style={{ flex: 1, minWidth: 0 }}>
          <strong style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title ?? chat.project?.name ?? "Chatbot"}</strong>
          {chat.conversation &&
            (renaming !== null ? (
              <input
                autoFocus
                data-testid="chatbot-rename-input"
                aria-label={t.renameLabel}
                value={renaming}
                maxLength={120}
                onChange={(e) => setRenaming(e.target.value)}
                onKeyDown={(e) => {
                  if (composing(e)) return;
                  if (e.key === "Enter") void chat.renameConversation(renaming).then((ok) => ok && setRenaming(null));
                  if (e.key === "Escape") setRenaming(null);
                }}
                onBlur={() => setRenaming(null)}
                style={{ width: "100%", fontSize: 12, padding: "1px 6px" }}
              />
            ) : (
              <span className="thcb-muted" style={{ display: "flex", gap: 4, fontSize: 12, alignItems: "center", minWidth: 0 }}>
                <span data-testid="chatbot-conversation-title" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {origin ? "↳ " : ""}
                  {chat.conversation.title || t.untitled}
                </span>
                <button type="button" className="thcb-link" style={{ textDecoration: "none" }} data-testid="chatbot-rename" aria-label={t.rename} title={t.rename} onClick={() => setRenaming(chat.conversation?.title ?? "")}>
                  ✎
                </button>
              </span>
            ))}
        </div>
        {persistence && (
          <span
            data-testid="chatbot-persistence"
            className="thcb-hide-narrow"
            title={persistence.durable ? "Conversations are stored in the database" : "Conversations are lost when the server stops"}
            style={{ fontSize: 11, padding: "2px 8px", borderRadius: 999, border: `1px solid ${persistence.durable ? "var(--thcb-success)" : "var(--thcb-warning)"}` }}
          >
            {persistence.durable ? t.saved : t.demo}
          </span>
        )}
        {chat.project?.auth?.mode === "demo" && (
          <span data-testid="chatbot-demo-identity" title="This project runs with unverified demo identity (development only)" style={{ fontSize: 11, padding: "2px 8px", borderRadius: 999, border: "1px solid var(--thcb-warning)" }}>
            {t.demoIdentity}
          </span>
        )}
        <button type="button" className="thcb-btn" data-testid="chatbot-new-chat" title={t.newChatHint} onClick={() => void chat.reset()}>
          {t.newChat}
        </button>
        {conversationControls && (
          <div style={{ position: "relative" }}>
            <button
              type="button"
              className="thcb-btn"
              data-testid="chatbot-conversation-menu"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={!chat.conversationId || !!chat.lifecycleBusy}
              onClick={() => setMenuOpen((o) => !o)}
            >
              {chat.lifecycleBusy === "exporting" ? t.exporting : chat.lifecycleBusy === "deleting" ? t.deleting : `${t.conversationMenu} ▾`}
            </button>
            {menuOpen && chat.conversationId && (
              <div role="menu" data-testid="chatbot-conversation-actions" className="thcb-menu" onKeyDown={(e) => e.key === "Escape" && setMenuOpen(false)}>
                <button type="button" role="menuitem" data-testid="chatbot-export-json" className="thcb-menu-item" onClick={() => void doExport("json")}>
                  {t.exportJson}
                </button>
                <button type="button" role="menuitem" data-testid="chatbot-export-markdown" className="thcb-menu-item" onClick={() => void doExport("markdown")}>
                  {t.exportMarkdown}
                </button>
                <span className="thcb-muted" style={{ fontSize: 11, padding: "0 6px 4px" }}>
                  {t.exportNote}
                </span>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="chatbot-delete-conversation"
                  className="thcb-menu-item"
                  style={{ color: "var(--thcb-danger)", borderTop: "1px solid var(--thcb-border)" }}
                  onClick={() => {
                    setMenuOpen(false);
                    setConfirming(true);
                  }}
                >
                  {t.deleteConversation}
                </button>
              </div>
            )}
          </div>
        )}
        {headerExtra}
      </header>
      {confirming && (
        <div style={{ position: "absolute", inset: 0, zIndex: 6, background: "var(--thcb-overlay)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="chatbot-confirm-title"
            aria-describedby="chatbot-confirm-body"
            data-testid="chatbot-delete-dialog"
            onKeyDown={(e) => e.key === "Escape" && chat.lifecycleBusy !== "deleting" && setConfirming(false)}
            style={{ background: "var(--thcb-bg)", borderRadius: 10, padding: 16, maxWidth: 360, boxShadow: "var(--thcb-shadow)", border: "1px solid var(--thcb-border)" }}
          >
            <strong id="chatbot-confirm-title">{t.confirmTitle}</strong>
            <p id="chatbot-confirm-body" style={{ fontSize: 13, lineHeight: 1.45 }}>
              {t.confirmBody}
            </p>
            {chat.noticeKind === "delete_failed" && (
              <p role="alert" className="thcb-error" style={{ fontSize: 12 }}>
                {t.deleteFailed}
              </p>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button ref={cancelRef} type="button" className="thcb-btn" data-testid="chatbot-delete-cancel" disabled={chat.lifecycleBusy === "deleting"} onClick={() => setConfirming(false)}>
                {t.cancel}
              </button>
              <button type="button" data-testid="chatbot-delete-confirm" className="thcb-btn-danger" disabled={chat.lifecycleBusy === "deleting"} onClick={() => void doDelete()}>
                {chat.lifecycleBusy === "deleting" ? t.deleting : t.confirmDelete}
              </button>
            </div>
          </div>
        </div>
      )}

      {actionConfirm && (
        <div style={{ position: "absolute", inset: 0, zIndex: 6, background: "var(--thcb-overlay)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="chatbot-action-confirm-title"
            data-testid="chatbot-action-confirm"
            onKeyDown={(e) => e.key === "Escape" && setActionConfirm(null)}
            style={{ background: "var(--thcb-bg)", borderRadius: 10, padding: 16, maxWidth: 380, boxShadow: "var(--thcb-shadow)", border: "1px solid var(--thcb-border)" }}
          >
            <strong id="chatbot-action-confirm-title">{t.actionConfirmTitle(actionConfirm.action.label ?? actionConfirm.action.command)}</strong>
            <p style={{ fontSize: 13, lineHeight: 1.45, margin: "8px 0" }}>{actionConfirm.action.run === "server" ? t.actionConfirmServer : t.actionConfirmPage}</p>
            {/* the exact parameters, as text: exactly what will be sent */}
            <dl data-testid="chatbot-action-params" style={{ fontSize: 13, margin: "0 0 12px", display: "grid", gridTemplateColumns: "auto 1fr", gap: "2px 10px" }}>
              {Object.entries(actionConfirm.action.params ?? {}).map(([k, v]) => (
                <div key={k} style={{ display: "contents" }}>
                  <dt style={{ fontWeight: 600 }}>{k}</dt>
                  <dd style={{ margin: 0, wordBreak: "break-word" }}>{typeof v === "string" ? v : JSON.stringify(v)}</dd>
                </div>
              ))}
              {!Object.keys(actionConfirm.action.params ?? {}).length && <dd style={{ margin: 0, gridColumn: "1 / -1", opacity: 0.7 }}>{t.actionNoParams}</dd>}
            </dl>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button ref={actionCancelRef} type="button" className="thcb-btn" data-testid="chatbot-action-cancel" onClick={() => setActionConfirm(null)}>
                {t.cancel}
              </button>
              <button
                type="button"
                className="thcb-btn-primary"
                data-testid="chatbot-action-confirm-run"
                onClick={() => {
                  const c = actionConfirm;
                  setActionConfirm(null);
                  void executeAction(c.turnId, c.index, c.action, true);
                }}
              >
                {t.actionConfirmRun}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="thcb-body">
        {showColumn && list()}
        <div className="thcb-main">
          <div ref={listRef} role="log" aria-live="polite" aria-busy={chat.busy} style={{ flex: 1, overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
            {chat.projectError && <p role="alert">{t.failedProject} ({chat.projectError})</p>}
            {chat.authRequired && (
              <div role="alert" data-testid="chatbot-auth-required" className="thcb-notice" style={{ fontSize: 14, padding: "8px 10px" }}>
                <p style={{ margin: "0 0 6px" }}>{t.authRequired}</p>
                <button type="button" className="thcb-btn" data-testid="chatbot-reconnect" onClick={() => void reconnect()}>
                  {t.reconnect}
                </button>
                {reconnectFailed && <span style={{ marginLeft: 8 }}>{t.reconnectFailed}</span>}
              </div>
            )}
            {chat.notice && (chat.noticeKind === "deleted" || chat.noticeKind === "deleted_elsewhere") && (
              <div role="status" data-testid="chatbot-deleted" data-kind={chat.noticeKind} className="thcb-ok">
                {chat.noticeKind === "deleted" ? t.deleted : t.deletedElsewhere}{" "}
                <button type="button" className="thcb-link" onClick={chat.dismissNotice}>
                  {t.dismiss}
                </button>
              </div>
            )}
            {exported && (
              <div role="status" data-testid="chatbot-exported" style={{ fontSize: 12, color: "var(--thcb-success)" }}>
                {t.exported}: {exported}
              </div>
            )}
            {chat.notice && chat.noticeKind !== "deleted" && chat.noticeKind !== "deleted_elsewhere" && !(confirming && chat.noticeKind === "delete_failed") && (
              <div role="alert" data-testid="chatbot-notice" data-kind={chat.noticeKind} className="thcb-notice">
                {noticeText(chat.noticeKind, chat.notice, t)}{" "}
                <button type="button" className="thcb-link" onClick={chat.dismissNotice}>
                  {t.dismiss}
                </button>
              </div>
            )}
            {chat.connection === "reconnecting" && (
              <div role="status" data-testid="chatbot-connection" className="thcb-muted" style={{ fontSize: 12 }}>
                {t.reconnecting}
              </div>
            )}
            {origin && (
              <div role="note" data-testid="chatbot-branch-banner" data-kind={origin.kind} className="thcb-ok" style={{ background: "var(--thcb-surface)", borderColor: "var(--thcb-border)" }}>
                ↳ {t.branchBanner[origin.kind]}{" "}
                <button type="button" className="thcb-link" data-testid="chatbot-open-original" onClick={() => void chat.openConversation(origin.conversationId)}>
                  {t.openOriginal}
                </button>
              </div>
            )}
            {!chat.turns.length &&
              (components?.EmptyState ? (
                <components.EmptyState greeting={greeting} />
              ) : (
                greeting && (
                  <div className="thcb-bubble thcb-bubble-assistant" style={{ alignSelf: "flex-start" }}>
                    {greeting}
                  </div>
                )
              ))}
            {!chat.turns.length && chat.project?.suggestions?.length ? (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {chat.project.suggestions.map((s) => (
                  <button key={s} type="button" className="thcb-chip" onClick={() => sendChip(s)}>
                    {s}
                  </button>
                ))}
              </div>
            ) : null}
            {chat.turns.map((turn) => (
              <TurnView
                key={turn.id}
                turn={turn}
                t={t}
                components={components}
                allowImage={allowImage}
                onAction={(a, i) => void clickAction(turn.id, i, a)}
                actionBusy={actionBusy}
                actionNotes={actionNotes}
                onReply={sendChip}
                controls={canBranch}
                editing={editingMsg?.id === turn.id ? editingMsg : null}
                onStartEdit={() => {
                  setDecision(null);
                  setEditingMsg({ id: turn.id, text: turn.text });
                }}
                onChangeEdit={(text) => setEditingMsg({ id: turn.id, text })}
                onCancelEdit={() => {
                  setEditingMsg(null);
                  setDecision(null);
                }}
                onSendEdit={(text) => void branch("edit", turn.id, text)}
                onRegenerate={() => void branch("regenerate", turn.id)}
                branching={chat.branching}
                readAloud={turn.role === "assistant" && turn.status !== "streaming" ? <ReadAloudButton v={voice} t={t} turn={turn} /> : null}
                decision={decision?.id === turn.id ? decision : null}
                onDecide={(choice) => decision && void branch(decision.kind, decision.id, decision.text, choice)}
              />
            ))}
            {chat.queueState === "paused" && (
              <div role="status" data-testid="chatbot-paused" data-reason={chat.pauseReason} className="thcb-notice" style={{ fontSize: 14, padding: "8px 10px" }}>
                <strong>{t.paused}.</strong> {chat.pauseReason ? t.pauseText[chat.pauseReason] : chat.pauseMessage}
                {chat.attention.map((item) => (
                  <div key={item.id} data-testid="chatbot-attention-item" data-state={item.state} style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6, fontSize: 12 }}>
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {t.needsDecision}: “{item.content}”{item.error ? ` (${item.error.message})` : ""}
                    </span>
                    <button type="button" className="thcb-btn" data-testid="chatbot-retry" disabled={chat.authRequired} onClick={() => void chat.retry(item.id)}>
                      {t.retry}
                    </button>
                    <button type="button" className="thcb-btn" data-testid="chatbot-skip" disabled={chat.authRequired} onClick={() => void chat.skip(item.id)}>
                      {t.skip}
                    </button>
                  </div>
                ))}
                {!chat.attention.length && (
                  <div style={{ marginTop: 6 }}>
                    <button type="button" className="thcb-btn" data-testid="chatbot-resume" disabled={chat.authRequired} onClick={() => void chat.resume()}>
                      {t.resume}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {(pending.length > 0 || uploading || uploadError) && (
            <div style={{ padding: "6px 14px", display: "flex", flexWrap: "wrap", gap: 6, borderTop: "1px solid var(--thcb-border)" }}>
              {pending.map((a) => (
                <span
                  key={a.id}
                  className={`thcb-chip${a.reading && a.reading.status !== "read" ? " thcb-chip-warn" : ""}`}
                  data-testid="chatbot-attachment"
                  data-reading={a.reading?.status ?? "unknown"}
                  data-reason={a.reading?.reason}
                >
                  📎 {a.name}
                  {a.reading && (
                    <span data-testid="chatbot-attachment-reading" style={{ opacity: 0.75, marginInlineStart: 4 }}>
                      · {t.fileReading(a.reading)}
                    </span>
                  )}{" "}
                  <button type="button" className="thcb-link" style={{ textDecoration: "none" }} aria-label={`${t.remove} ${a.name}`} onClick={() => setPending((p) => p.filter((x) => x.id !== a.id))}>
                    ×
                  </button>
                </span>
              ))}
              {uploading && <span className="thcb-chip">{t.uploading}</span>}
              {uploadError && (
                <span role="alert" className="thcb-chip thcb-error" style={{ borderColor: "var(--thcb-danger)" }}>
                  {uploadError}
                </span>
              )}
            </div>
          )}

          {(chat.queue.length > 0 || queueFull) && (
            <div data-testid="chatbot-queue" aria-live="polite" style={{ padding: "6px 14px", borderTop: "1px solid var(--thcb-border)", display: "flex", flexDirection: "column", gap: 4 }}>
              {chat.queue.length > 0 && (
                <div className="thcb-muted" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                  <strong data-testid="chatbot-queue-count">
                    {t.queued} ({chat.queue.length}/{chat.queueLimit})
                  </strong>
                  <span style={{ flex: 1 }}>{chat.queueState === "paused" ? t.queuePaused : t.queuedHint}</span>
                  <button
                    type="button"
                    data-testid="chatbot-queue-clear"
                    className="thcb-link"
                    onClick={() => {
                      void chat.clearQueue();
                      setQueueFull(false);
                    }}
                  >
                    {t.clearQueue}
                  </button>
                </div>
              )}
              <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 4 }}>
                {chat.queue.map((q, i) => (
                  <li key={q.id} data-testid="chatbot-queued-item" data-status={q.status} className="thcb-chip" style={{ display: "flex", gap: 6, borderRadius: 8, alignItems: "center" }}>
                    <span aria-hidden className="thcb-muted" style={{ minWidth: 18 }}>
                      {i + 1}.
                    </span>
                    {editing?.id === q.id ? (
                      <>
                        <input
                          data-testid="chatbot-queued-edit-input"
                          aria-label={`${t.edit} ${q.text}`}
                          value={editing.text}
                          onChange={(e) => setEditing({ id: q.id, text: e.target.value })}
                          onKeyDown={(e) => {
                            if (composing(e)) return;
                            if (e.key === "Enter") void saveEdit();
                            if (e.key === "Escape") setEditing(null);
                          }}
                          style={{ flex: 1, fontSize: 12 }}
                        />
                        <button type="button" data-testid="chatbot-queued-save" className="thcb-link" onClick={() => void saveEdit()}>
                          {t.save}
                        </button>
                        <button type="button" className="thcb-link" onClick={() => setEditing(null)}>
                          {t.cancel}
                        </button>
                      </>
                    ) : (
                      <>
                        <span data-testid="chatbot-queued-text" style={{ flex: 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          {q.text || q.attachments.map((a) => `📎 ${a.name}`).join(" ")}
                        </span>
                        <span className="thcb-muted" style={{ fontSize: 11 }}>
                          {q.status === "sending" ? t.sending : t.waiting}
                        </span>
                        {q.status === "queued" && (
                          <>
                            <button type="button" data-testid="chatbot-queued-edit" aria-label={`${t.edit} ${q.text}`} className="thcb-link" style={{ textDecoration: "none" }} onClick={() => setEditing({ id: q.id, text: q.text })}>
                              ✎
                            </button>
                            <button
                              type="button"
                              data-testid="chatbot-queued-remove"
                              aria-label={`${t.remove} ${q.text}`}
                              className="thcb-link"
                              style={{ textDecoration: "none" }}
                              onClick={() => {
                                void chat.dequeue(q.id);
                                setQueueFull(false);
                              }}
                            >
                              ×
                            </button>
                          </>
                        )}
                      </>
                    )}
                  </li>
                ))}
              </ol>
              {queueFull && (
                <span role="alert" className="thcb-error" style={{ fontSize: 12 }}>
                  {t.queueFull}
                </span>
              )}
            </div>
          )}

          <VoiceBar v={voice} t={t} />
          <form onSubmit={submit} style={{ display: "flex", gap: 8, padding: 10, borderTop: "1px solid var(--thcb-border)" }}>
            {chat.project?.features.attachments && (
              <>
                <input ref={fileRef} type="file" hidden onChange={(e) => void onFile(e.target.files?.[0])} data-testid="chatbot-file" />
                <button type="button" className="thcb-btn" aria-label={t.attach} title={t.attach} onClick={() => fileRef.current?.click()} disabled={uploading}>
                  📎
                </button>
              </>
            )}
            <MicButton v={voice} t={t} />
            <textarea
              ref={inputRef}
              data-testid="chatbot-input"
              aria-label={t.placeholder}
              placeholder={t.placeholder}
              value={input}
              rows={1}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !composing(e)) {
                  e.preventDefault();
                  submit();
                }
              }}
              style={{ flex: 1, resize: "none", padding: "8px 10px", minWidth: 0 }}
            />
            {chat.busy && (
              <button type="button" data-testid="chatbot-stop" className="thcb-btn-primary" onClick={() => void chat.stop()} style={{ background: "var(--thcb-text-muted)" }}>
                {t.stop}
              </button>
            )}
            <button type="submit" data-testid="chatbot-send" className="thcb-btn-primary" disabled={chat.authRequired || (!input.trim() && !pending.length)}>
              {t.send}
            </button>
          </form>
        </div>
        {conversationList && listOpen && (
          <div className="thcb-drawer" data-testid="chatbot-conversations-drawer" onKeyDown={(e) => e.key === "Escape" && setListOpen(false)}>
            {list(() => setListOpen(false))}
            <button type="button" className="thcb-drawer-backdrop" aria-label={t.closeList} tabIndex={-1} onClick={() => setListOpen(false)} />
          </div>
        )}
      </div>
    </section>
  );
}

function noticeText(kind: string | null, fallback: string, t: ChatText): string {
  switch (kind) {
    case "reset_failed":
      return t.resetFailed;
    case "conflict":
      return t.conflict;
    case "export_failed":
      return t.exportFailed;
    case "delete_failed":
      return t.deleteFailed;
    case "branch_failed":
      return t.branchFailed;
    case "rename_failed":
      return t.renameFailed;
    case "open_failed":
      return t.openFailed;
    default:
      return fallback;
  }
}

interface TurnProps {
  turn: ChatTurn;
  t: ChatText;
  components?: ChatComponents;
  allowImage?: (src: string) => boolean;
  onAction: (a: ChatAction, index: number) => void;
  /** "<turnId>:<index>" of the action being checked or run. */
  actionBusy: Record<string, true>;
  actionNotes: Record<string, { kind: "ok" | "error"; text: string }>;
  onReply: (text: string) => void;
  controls: boolean;
  editing: { id: string; text: string } | null;
  onStartEdit: () => void;
  onChangeEdit: (text: string) => void;
  onCancelEdit: () => void;
  onSendEdit: (text: string) => void;
  onRegenerate: () => void;
  branching: boolean;
  decision: { kind: "edit" | "regenerate"; pending: number } | null;
  onDecide: (choice: "keep" | "cancel") => void;
  /** Read aloud / Stop speaking (2.9), when voice is on. */
  readAloud?: ReactNode;
}

function TurnView(p: TurnProps) {
  const { turn, t, components } = p;
  const mine = turn.role === "user";
  const streaming = turn.status === "streaming";
  const settled = !streaming;
  const MarkdownView = components?.Markdown;
  // numbers the answer cites that match no source given with it (checked again on every render, also for restored answers)
  const unknownCitations = mine || streaming ? [] : checkCitations(turn.text, turn.citations).unknown;
  const body = mine ? (
    turn.text
  ) : MarkdownView ? (
    <MarkdownView text={turn.text} streaming={streaming} />
  ) : (
    <Markdown
      text={turn.text}
      allowImage={p.allowImage}
      citations={turn.citations ?? []}
      labels={{ imageBlocked: t.imageBlocked, code: t.code, unknownSource: t.unknownSource }}
      renderCode={(b) => (components?.CodeBlock ? <components.CodeBlock lang={b.lang} code={b.code} open={b.open} /> : <CodeBlock {...b} t={t} />)}
    />
  );
  return (
    <div data-testid={`chatbot-turn-${turn.role}`} data-status={turn.status} data-id={turn.id} style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: mine ? "flex-end" : "flex-start" }}>
      {p.editing ? (
        <div className="thcb-bubble thcb-bubble-assistant" style={{ width: "min(100%, 520px)" }} data-testid="chatbot-message-editor">
          <textarea
            autoFocus
            data-testid="chatbot-message-edit-input"
            aria-label={t.editMessage}
            value={p.editing.text}
            rows={Math.min(8, Math.max(2, p.editing.text.split("\n").length))}
            onChange={(e) => p.onChangeEdit(e.target.value)}
            onKeyDown={(e) => {
              if (composing(e)) return;
              if (e.key === "Escape") p.onCancelEdit();
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && p.editing!.text.trim()) p.onSendEdit(p.editing!.text);
            }}
            style={{ width: "100%", padding: "6px 8px", resize: "vertical" }}
          />
          <p className="thcb-muted" style={{ fontSize: 12, margin: "6px 0" }}>
            {t.editHint}
          </p>
          <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
            <button type="button" className="thcb-btn" onClick={p.onCancelEdit}>
              {t.cancel}
            </button>
            <button type="button" className="thcb-btn-primary" data-testid="chatbot-message-edit-send" disabled={!p.editing.text.trim() || p.branching} onClick={() => p.onSendEdit(p.editing!.text)}>
              {p.branching ? t.branching : t.sendAsBranch}
            </button>
          </div>
        </div>
      ) : (
        <div className={`thcb-bubble ${mine ? "thcb-bubble-user" : "thcb-bubble-assistant"}`} data-testid="chatbot-message-text">
          {turn.text ? body : streaming ? <span className="thcb-muted">{t.streaming}</span> : ""}
          {streaming && turn.text && <span className="thcb-cursor" aria-hidden />}
          {turn.attachments?.length ? (
            <div style={{ fontSize: 12, opacity: 0.8 }}>
              {turn.attachments.map((a) => (
                <span key={a.id} title={a.reading ? t.fileReading(a.reading) : undefined} style={{ marginInlineEnd: 8 }}>
                  📎 {a.name}
                  {a.reading && a.reading.status !== "read" ? ` (${t.fileReading(a.reading)})` : ""}
                </span>
              ))}
            </div>
          ) : null}
          {turn.fallback && (
            <div data-testid="chatbot-answered-by-backup" style={{ fontSize: 12, opacity: 0.7 }}>
              {t.answeredByBackup}
            </div>
          )}
          {turn.status === "cancelled" && <div style={{ fontSize: 12, opacity: 0.7 }}>{t.stopped}</div>}
          {turn.status === "interrupted" && <div style={{ fontSize: 12, color: "var(--thcb-warning)" }}>{t.interrupted}</div>}
          {turn.status === "error" && (
            <div role="alert" className="thcb-error" style={{ fontSize: 12 }}>
              {turn.error ?? t.failedAnswer}
            </div>
          )}
        </div>
      )}
      {p.decision && (
        <div role="group" data-testid="chatbot-branch-decision" className="thcb-notice" style={{ maxWidth: "85%" }}>
          <p style={{ margin: "0 0 6px" }}>{t.pendingDecision(p.decision.pending)}</p>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" className="thcb-btn" data-testid="chatbot-branch-keep" disabled={p.branching} onClick={() => p.onDecide("keep")}>
              {t.keepPending}
            </button>
            <button type="button" className="thcb-btn" data-testid="chatbot-branch-cancel-pending" disabled={p.branching} onClick={() => p.onDecide("cancel")}>
              {t.cancelPending}
            </button>
            <button type="button" className="thcb-link" onClick={p.onCancelEdit}>
              {t.cancel}
            </button>
          </div>
        </div>
      )}
      {!p.editing && settled && (
        <div className="thcb-msg-tools">
          {!mine && turn.text && <CopyButton text={turn.text} label={t.copyAnswer} t={t} testId="chatbot-copy-answer" />}
          {!mine && p.readAloud}
          {mine && p.controls && turn.status === "complete" && (
            <button type="button" className="thcb-btn" data-testid="chatbot-edit-message" onClick={p.onStartEdit} title={t.editHint}>
              {t.editMessage}
            </button>
          )}
          {!mine && p.controls && (
            <button type="button" className="thcb-btn" data-testid="chatbot-regenerate" disabled={p.branching} onClick={p.onRegenerate} title={t.regenerateHint}>
              {t.regenerate}
            </button>
          )}
        </div>
      )}
      {!mine && settled && unknownCitations.length > 0 && (
        <div role="note" data-testid="chatbot-citation-warning" className="thcb-muted" style={{ fontSize: 12, maxWidth: "85%" }}>
          ⚠ {t.citationUnknown(unknownCitations)}
        </div>
      )}
      {turn.citations?.length ? components?.Sources ? <components.Sources citations={turn.citations} label={t.sources} /> : <Sources citations={turn.citations} label={t.sources} t={t} /> : null}
      {turn.actions?.map((a, i) =>
        a.type === "suggest_replies" ? (
          <div key={i} style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {a.replies.map((r) => (
              <button key={r} type="button" className="thcb-chip" onClick={() => p.onReply(r)}>
                {r}
              </button>
            ))}
          </div>
        ) : (
          <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 2 }}>
            <button
              type="button"
              className="thcb-chip"
              onClick={() => p.onAction(a, i)}
              disabled={!!p.actionBusy[`${turn.id}:${i}`]}
              aria-busy={!!p.actionBusy[`${turn.id}:${i}`]}
              data-testid="chatbot-action"
              data-run={a.type === "ui_command" ? (a.run ?? "client") : undefined}
            >
              {a.label ?? (a.type === "navigate" ? `→ ${a.to}` : a.command)}
              {a.type === "ui_command" && a.confirm ? " …" : ""}
            </button>
            {p.actionNotes[`${turn.id}:${i}`] && (
              <span
                role={p.actionNotes[`${turn.id}:${i}`].kind === "error" ? "alert" : "status"}
                data-testid="chatbot-action-result"
                data-kind={p.actionNotes[`${turn.id}:${i}`].kind}
                className={p.actionNotes[`${turn.id}:${i}`].kind === "error" ? "thcb-error" : undefined}
                style={{ fontSize: 12 }}
              >
                {p.actionNotes[`${turn.id}:${i}`].text}
              </span>
            )}
          </div>
        ),
      )}
    </div>
  );
}

/** A copy button that says whether the copy worked (announced to screen readers). */
export function CopyButton({ text, label, t, testId }: { text: string; label: string; t: ChatText; testId?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), state === "copied" ? 2_000 : 5_000);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <>
      <button type="button" className="thcb-btn" data-testid={testId} data-state={state} aria-label={label} onClick={() => void copyText(text).then((ok) => setState(ok ? "copied" : "failed"))}>
        {state === "copied" ? `✓ ${t.copied}` : t.copy}
      </button>
      <span role="status" aria-live="polite" className={state === "failed" ? "thcb-error" : "thcb-muted"} style={{ fontSize: 11, alignSelf: "center" }}>
        {state === "copied" ? t.copied : state === "failed" ? t.copyFailed : ""}
      </span>
    </>
  );
}

function CodeBlock({ lang, code, t }: { lang: string; code: string; open: boolean; t: ChatText }) {
  return (
    <div className="thcb-codeblock" data-testid="chatbot-code-block">
      <div className="thcb-codeblock-bar">
        <span style={{ flex: 1 }}>{lang || t.code}</span>
        <CopyButton text={code} label={t.copyCode} t={t} testId="chatbot-copy-code" />
      </div>
      <pre className="thcb-pre" tabIndex={0}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function where(c: Citation, t: Pick<ChatText, "page" | "effective">): string {
  return [c.location?.page ? `${t.page} ${c.location.page}` : "", c.location?.section ?? "", c.effectiveAt ? `${t.effective} ${c.effectiveAt}` : ""].filter(Boolean).join(" · ");
}

function Sources({ citations, label, t }: { citations: Citation[]; label: string; t: Pick<ChatText, "page" | "effective"> }) {
  return (
    <details data-testid="chatbot-sources" style={{ fontSize: 12, maxWidth: "85%" }}>
      <summary className="thcb-muted" style={{ cursor: "pointer" }}>
        {label} ({citations.length})
      </summary>
      <ol style={{ margin: "6px 0 0", paddingLeft: 18 }}>
        {citations.map((c) => (
          <li key={c.index} value={c.index}>
            {c.url && /^https?:\/\//.test(c.url) ? (
              <a href={c.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--thcb-primary)" }}>
                {c.title}
              </a>
            ) : (
              <strong>{c.title}</strong>
            )}
            {where(c, t) && (
              <span className="thcb-muted" data-testid="chatbot-source-location">
                {" "}
                — {where(c, t)}
              </span>
            )}
            <div className="thcb-muted">{c.snippet}</div>
          </li>
        ))}
      </ol>
    </details>
  );
}

/** Browser download of an export (an object URL that is released right after the click). */
function download(file: { filename: string; contentType: string; text: string }) {
  if (typeof document === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) return;
  const url = URL.createObjectURL(new Blob([file.text], { type: file.contentType }));
  const a = document.createElement("a");
  a.href = url;
  a.download = file.filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
