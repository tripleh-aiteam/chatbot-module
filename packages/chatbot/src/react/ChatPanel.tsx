import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import type { AttachmentRef, ChatAction, Citation } from "../client/index.js";
import { useChat, type ChatTurn, type UseChatOptions } from "./useChat.js";

export type CommandHandlers = Record<string, (params?: Record<string, unknown>) => void | Promise<void>>;

export interface ChatTheme {
  primaryColor?: string;
  radius?: number;
  fontFamily?: string;
}

export interface ChatPanelProps extends UseChatOptions {
  /** Title in the header; defaults to the project's name. */
  title?: string;
  language?: "en" | "ko";
  theme?: ChatTheme;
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
  style?: CSSProperties;
  className?: string;
}

const TEXT = {
  en: {
    placeholder: "Type a message…",
    send: "Send",
    stop: "Stop",
    newChat: "New chat",
    attach: "Attach a file",
    sources: "Sources",
    stopped: "Stopped.",
    demo: "Demo memory: not saved",
    saved: "Saved",
    failedProject: "This chatbot is not available right now.",
    uploading: "Uploading…",
    remove: "Remove",
    demoIdentity: "Demo identity: not signed in",
    authRequired: "Your session has ended. Sign in again, then press Reconnect. Unsent text was kept; nothing was re-sent.",
    reconnect: "Reconnect",
    reconnectFailed: "Still not signed in.",
    queued: "Queued",
    queuedHint: "Answered in this order, one at a time.",
    queuePaused: "Paused: nothing starts until you press Resume.",
    clearQueue: "Clear",
    queueFull: "The queue is full. Wait for an answer or remove a queued message.",
    sending: "Sending…",
    waiting: "Waiting",
    edit: "Edit",
    save: "Save",
    cancel: "Cancel",
    resume: "Resume",
    retry: "Retry",
    skip: "Skip",
    paused: "Paused",
    interrupted: "Interrupted: the outcome is unknown and it was not repeated automatically.",
    failedAnswer: "This answer failed.",
    reconnecting: "Connection lost. Reconnecting… (answers continue on the server)",
    dismiss: "Dismiss",
    needsDecision: "Needs a decision",
    resetFailed: "The previous conversation's waiting messages could not be cancelled. They stay in that conversation (never in this one); open it again to remove them.",
    conflict: "That message changed or has already started. The list was refreshed.",
    newChatHint: "Start a new, empty conversation. The current one is kept.",
    conversationMenu: "Conversation",
    exportJson: "Export (JSON)",
    exportMarkdown: "Export (Markdown)",
    exportNote: "Exports contain the text, sources and file names. File contents are not included.",
    exporting: "Exporting…",
    exported: "Downloaded",
    exportFailed: "The export failed. Nothing was changed; try again.",
    deleteConversation: "Delete conversation…",
    confirmTitle: "Delete this conversation?",
    confirmBody:
      "This permanently deletes its messages, its waiting messages and files attached only to it. An answer being generated is stopped. It cannot be undone. Text already sent to the AI model provider cannot be recalled. Export it first if you want a copy.",
    confirmDelete: "Delete",
    deleting: "Deleting…",
    deleted: "The conversation was deleted.",
    deletedElsewhere: "This conversation was deleted in another tab or window, or by the retention policy.",
    deleteFailed: "The conversation was not deleted. Try again.",
    pauseText: {
      stopped: "Stopped. Waiting messages start only when you press Resume.",
      failed: "An answer failed. Retry it, or Skip it to continue with the next message.",
      auth_required: "Your sign-in expired before the next message could start. Sign in again (Reconnect), then press Resume.",
      recovery: "An answer was interrupted (for example the server restarted). Its outcome is unknown, so it was not repeated. Retry or Skip it.",
    },
  },
  ko: {
    placeholder: "메시지를 입력하세요…",
    send: "보내기",
    stop: "중지",
    newChat: "새 대화",
    attach: "파일 첨부",
    sources: "출처",
    stopped: "중지했습니다.",
    demo: "데모 메모리: 저장되지 않음",
    saved: "저장됨",
    failedProject: "지금은 챗봇을 사용할 수 없습니다.",
    uploading: "업로드 중…",
    remove: "삭제",
    demoIdentity: "데모 신원: 로그인하지 않음",
    authRequired: "세션이 끝났습니다. 다시 로그인한 뒤 다시 연결을 누르세요. 보내지 못한 글은 남겨 두었고 자동으로 다시 보내지 않았습니다.",
    reconnect: "다시 연결",
    reconnectFailed: "아직 로그인되지 않았습니다.",
    queued: "대기 중",
    queuedHint: "이 순서대로 하나씩 답변합니다.",
    queuePaused: "일시 중지됨: 다시 시작을 누를 때까지 시작하지 않습니다.",
    clearQueue: "모두 지우기",
    queueFull: "대기열이 가득 찼습니다. 답변을 기다리거나 대기 중인 메시지를 지우세요.",
    sending: "보내는 중…",
    waiting: "대기",
    edit: "수정",
    save: "저장",
    cancel: "취소",
    resume: "다시 시작",
    retry: "다시 시도",
    skip: "건너뛰기",
    paused: "일시 중지됨",
    interrupted: "중단됨: 결과를 알 수 없어 자동으로 반복하지 않았습니다.",
    failedAnswer: "답변에 실패했습니다.",
    reconnecting: "연결이 끊겼습니다. 다시 연결하는 중… (답변은 서버에서 계속됩니다)",
    dismiss: "닫기",
    needsDecision: "결정 필요",
    resetFailed: "이전 대화의 대기 중인 메시지를 취소하지 못했습니다. 그 메시지는 이전 대화에만 남아 있으며(이 대화로 옮겨지지 않음), 이전 대화를 다시 열어 지울 수 있습니다.",
    conflict: "그 메시지는 이미 변경되었거나 시작되었습니다. 목록을 새로 고쳤습니다.",
    newChatHint: "새 빈 대화를 시작합니다. 현재 대화는 그대로 남습니다.",
    conversationMenu: "대화",
    exportJson: "내보내기 (JSON)",
    exportMarkdown: "내보내기 (Markdown)",
    exportNote: "내보내기에는 글, 출처, 파일 이름이 들어갑니다. 파일 내용은 포함되지 않습니다.",
    exporting: "내보내는 중…",
    exported: "다운로드함",
    exportFailed: "내보내기에 실패했습니다. 아무것도 바뀌지 않았으니 다시 시도하세요.",
    deleteConversation: "대화 삭제…",
    confirmTitle: "이 대화를 삭제할까요?",
    confirmBody:
      "이 대화의 메시지, 대기 중인 메시지, 이 대화에만 첨부된 파일을 영구히 삭제합니다. 생성 중인 답변은 중지됩니다. 되돌릴 수 없습니다. 이미 AI 모델 제공자에게 보낸 내용은 회수할 수 없습니다. 사본이 필요하면 먼저 내보내세요.",
    confirmDelete: "삭제",
    deleting: "삭제 중…",
    deleted: "대화를 삭제했습니다.",
    deletedElsewhere: "이 대화는 다른 탭이나 창에서, 또는 보관 정책에 따라 삭제되었습니다.",
    deleteFailed: "대화를 삭제하지 못했습니다. 다시 시도하세요.",
    pauseText: {
      stopped: "중지했습니다. 대기 중인 메시지는 다시 시작을 눌러야 시작됩니다.",
      failed: "답변에 실패했습니다. 다시 시도하거나 건너뛰어 다음 메시지로 진행하세요.",
      auth_required: "다음 메시지를 시작하기 전에 로그인이 만료되었습니다. 다시 로그인(다시 연결)한 뒤 다시 시작을 누르세요.",
      recovery: "답변이 중단되었습니다(예: 서버 재시작). 결과를 알 수 없어 반복하지 않았습니다. 다시 시도하거나 건너뛰세요.",
    },
  },
} as const;

export function ChatPanel(props: ChatPanelProps) {
  const { title, language = "en", theme, onAction, commands, headerExtra, style, className, conversationControls = true, onExport, ...chatOptions } = props;
  const chat = useChat(chatOptions);
  const t = TEXT[language];
  const primary = theme?.primaryColor ?? "#2F6FEB";
  const radius = theme?.radius ?? 12;
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<AttachmentRef[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [reconnectFailed, setReconnectFailed] = useState(false);
  const [queueFull, setQueueFull] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [exported, setExported] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  // a different conversation (New chat, deletion elsewhere) closes the menu, the dialog and the last export note
  useEffect(() => {
    setMenuOpen(false);
    setConfirming(false);
    setExported(null);
  }, [chat.conversationId]);
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
  }, [confirming]);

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

  async function onFile(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    setUploadError(null);
    try {
      const ref = await chat.upload(file);
      setPending((p) => [...p, ref]);
    } catch (e) {
      setUploadError((e as Error).message);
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

  const persistence = chat.project?.features.persistence;
  const greeting = chat.project?.greeting?.[language] ?? chat.project?.greeting?.en;

  return (
    <section
      className={className}
      aria-label={title ?? chat.project?.name ?? "Chatbot"}
      data-testid="chatbot-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        background: "#fff",
        color: "#1A1D23",
        border: "1px solid #E6E8EC",
        borderRadius: radius,
        overflow: "hidden",
        fontFamily: theme?.fontFamily ?? "system-ui, -apple-system, 'Segoe UI', sans-serif",
        fontSize: 14,
        minHeight: 360,
        position: "relative",
        ...style,
      }}
    >
      <header style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderBottom: "1px solid #E6E8EC" }}>
        <strong style={{ flex: 1 }}>{title ?? chat.project?.name ?? "Chatbot"}</strong>
        {persistence && (
          <span
            data-testid="chatbot-persistence"
            title={persistence.durable ? "Conversations are stored in the database" : "Conversations are lost when the server stops"}
            style={{
              fontSize: 11,
              padding: "2px 8px",
              borderRadius: 999,
              border: `1px solid ${persistence.durable ? "#1F9D55" : "#C77700"}`,
            }}
          >
            {persistence.durable ? t.saved : t.demo}
          </span>
        )}
        {chat.project?.auth?.mode === "demo" && (
          <span data-testid="chatbot-demo-identity" title="This project runs with unverified demo identity (development only)" style={{ fontSize: 11, padding: "2px 8px", borderRadius: 999, border: "1px solid #C77700" }}>
            {t.demoIdentity}
          </span>
        )}
        <button type="button" data-testid="chatbot-new-chat" title={t.newChatHint} onClick={() => void chat.reset()} style={ghostButton}>
          {t.newChat}
        </button>
        {conversationControls && (
          <div style={{ position: "relative" }}>
            <button
              type="button"
              data-testid="chatbot-conversation-menu"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={!chat.conversationId || !!chat.lifecycleBusy}
              onClick={() => setMenuOpen((o) => !o)}
              style={ghostButton}
            >
              {chat.lifecycleBusy === "exporting" ? t.exporting : chat.lifecycleBusy === "deleting" ? t.deleting : `${t.conversationMenu} ▾`}
            </button>
            {menuOpen && chat.conversationId && (
              <div
                role="menu"
                data-testid="chatbot-conversation-actions"
                onKeyDown={(e) => e.key === "Escape" && setMenuOpen(false)}
                style={{ position: "absolute", right: 0, top: "calc(100% + 4px)", zIndex: 3, background: "#fff", border: "1px solid #E6E8EC", borderRadius: 8, padding: 6, width: 230, boxShadow: "0 6px 20px rgba(0,0,0,.12)", display: "flex", flexDirection: "column", gap: 4 }}
              >
                <button type="button" role="menuitem" data-testid="chatbot-export-json" style={menuItem} onClick={() => void doExport("json")}>
                  {t.exportJson}
                </button>
                <button type="button" role="menuitem" data-testid="chatbot-export-markdown" style={menuItem} onClick={() => void doExport("markdown")}>
                  {t.exportMarkdown}
                </button>
                <span style={{ fontSize: 11, color: "#5B6270", padding: "0 6px 4px" }}>{t.exportNote}</span>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="chatbot-delete-conversation"
                  style={{ ...menuItem, color: "#B42318", borderTop: "1px solid #F0F1F3" }}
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
        <div style={{ position: "absolute", inset: 0, zIndex: 4, background: "rgba(26,29,35,.35)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="chatbot-confirm-title"
            aria-describedby="chatbot-confirm-body"
            data-testid="chatbot-delete-dialog"
            onKeyDown={(e) => e.key === "Escape" && chat.lifecycleBusy !== "deleting" && setConfirming(false)}
            style={{ background: "#fff", borderRadius: 10, padding: 16, maxWidth: 360, boxShadow: "0 10px 30px rgba(0,0,0,.25)" }}
          >
            <strong id="chatbot-confirm-title">{t.confirmTitle}</strong>
            <p id="chatbot-confirm-body" style={{ fontSize: 13, lineHeight: 1.45 }}>
              {t.confirmBody}
            </p>
            {chat.noticeKind === "delete_failed" && (
              <p role="alert" style={{ fontSize: 12, color: "#B42318" }}>
                {t.deleteFailed}
              </p>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button ref={cancelRef} type="button" data-testid="chatbot-delete-cancel" style={ghostButton} disabled={chat.lifecycleBusy === "deleting"} onClick={() => setConfirming(false)}>
                {t.cancel}
              </button>
              <button
                type="button"
                data-testid="chatbot-delete-confirm"
                style={{ ...primaryButton, background: "#B42318" }}
                disabled={chat.lifecycleBusy === "deleting"}
                onClick={() => void doDelete()}
              >
                {chat.lifecycleBusy === "deleting" ? t.deleting : t.confirmDelete}
              </button>
            </div>
          </div>
        </div>
      )}

      <div ref={listRef} role="log" aria-live="polite" style={{ flex: 1, overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        {chat.projectError && <p role="alert">{t.failedProject} ({chat.projectError})</p>}
        {chat.authRequired && (
          <div role="alert" data-testid="chatbot-auth-required" style={{ border: "1px solid #C77700", borderRadius: 8, padding: "8px 10px", background: "#FFF8EC" }}>
            <p style={{ margin: "0 0 6px" }}>{t.authRequired}</p>
            <button type="button" data-testid="chatbot-reconnect" onClick={() => void reconnect()} style={ghostButton}>
              {t.reconnect}
            </button>
            {reconnectFailed && <span style={{ marginLeft: 8 }}>{t.reconnectFailed}</span>}
          </div>
        )}
        {chat.notice && (chat.noticeKind === "deleted" || chat.noticeKind === "deleted_elsewhere") && (
          <div role="status" data-testid="chatbot-deleted" data-kind={chat.noticeKind} style={{ border: "1px solid #1F9D55", borderRadius: 8, padding: "6px 10px", background: "#EFFAF3", fontSize: 12 }}>
            {chat.noticeKind === "deleted" ? t.deleted : t.deletedElsewhere}{" "}
            <button type="button" style={linkButton} onClick={chat.dismissNotice}>
              {t.dismiss}
            </button>
          </div>
        )}
        {exported && (
          <div role="status" data-testid="chatbot-exported" style={{ fontSize: 12, color: "#1F7A44" }}>
            {t.exported}: {exported}
          </div>
        )}
        {chat.notice && chat.noticeKind !== "deleted" && chat.noticeKind !== "deleted_elsewhere" && !(confirming && chat.noticeKind === "delete_failed") && (
          <div role="alert" data-testid="chatbot-notice" style={{ border: "1px solid #C77700", borderRadius: 8, padding: "6px 10px", background: "#FFF8EC", fontSize: 12 }}>
            {chat.noticeKind === "reset_failed"
              ? t.resetFailed
              : chat.noticeKind === "conflict"
                ? t.conflict
                : chat.noticeKind === "export_failed"
                  ? t.exportFailed
                  : chat.noticeKind === "delete_failed"
                    ? t.deleteFailed
                    : chat.notice}{" "}
            <button type="button" style={linkButton} onClick={chat.dismissNotice}>
              {t.dismiss}
            </button>
          </div>
        )}
        {chat.connection === "reconnecting" && (
          <div role="status" data-testid="chatbot-connection" style={{ fontSize: 12, color: "#5B6270" }}>
            {t.reconnecting}
          </div>
        )}
        {!chat.turns.length && greeting && <Bubble role="assistant">{greeting}</Bubble>}
        {!chat.turns.length && chat.project?.suggestions?.length ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {chat.project.suggestions.map((s) => (
              <button key={s} type="button" style={chipButton} onClick={() => sendChip(s)}>
                {s}
              </button>
            ))}
          </div>
        ) : null}
        {chat.turns.map((turn) => (
          <TurnView key={turn.id} turn={turn} t={t} primary={primary} onAction={runAction} onReply={sendChip} />
        ))}
        {chat.queueState === "paused" && (
          <div role="status" data-testid="chatbot-paused" data-reason={chat.pauseReason} style={{ border: "1px solid #C77700", borderRadius: 8, padding: "8px 10px", background: "#FFF8EC" }}>
            <strong>{t.paused}.</strong> {chat.pauseReason ? t.pauseText[chat.pauseReason] : chat.pauseMessage}
            {chat.attention.map((item) => (
              <div key={item.id} data-testid="chatbot-attention-item" data-state={item.state} style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6, fontSize: 12 }}>
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {t.needsDecision}: “{item.content}”{item.error ? ` (${item.error.message})` : ""}
                </span>
                <button type="button" data-testid="chatbot-retry" style={ghostButton} disabled={chat.authRequired} onClick={() => void chat.retry(item.id)}>
                  {t.retry}
                </button>
                <button type="button" data-testid="chatbot-skip" style={ghostButton} disabled={chat.authRequired} onClick={() => void chat.skip(item.id)}>
                  {t.skip}
                </button>
              </div>
            ))}
            {!chat.attention.length && (
              <div style={{ marginTop: 6 }}>
                <button type="button" data-testid="chatbot-resume" style={ghostButton} disabled={chat.authRequired} onClick={() => void chat.resume()}>
                  {t.resume}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {(pending.length > 0 || uploading || uploadError) && (
        <div style={{ padding: "6px 14px", display: "flex", flexWrap: "wrap", gap: 6, borderTop: "1px solid #E6E8EC" }}>
          {pending.map((a) => (
            <span key={a.id} style={chipStatic}>
              📎 {a.name}{" "}
              <button type="button" aria-label={`${t.remove} ${a.name}`} style={linkButton} onClick={() => setPending((p) => p.filter((x) => x.id !== a.id))}>
                ×
              </button>
            </span>
          ))}
          {uploading && <span style={chipStatic}>{t.uploading}</span>}
          {uploadError && <span role="alert" style={{ ...chipStatic, borderColor: "#D64545" }}>{uploadError}</span>}
        </div>
      )}

      {(chat.queue.length > 0 || queueFull) && (
        <div data-testid="chatbot-queue" aria-live="polite" style={{ padding: "6px 14px", borderTop: "1px solid #E6E8EC", display: "flex", flexDirection: "column", gap: 4 }}>
          {chat.queue.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#5B6270" }}>
              <strong data-testid="chatbot-queue-count">
                {t.queued} ({chat.queue.length}/{chat.queueLimit})
              </strong>
              <span style={{ flex: 1 }}>{chat.queueState === "paused" ? t.queuePaused : t.queuedHint}</span>
              <button type="button" data-testid="chatbot-queue-clear" style={linkButton} onClick={() => { void chat.clearQueue(); setQueueFull(false); }}>
                {t.clearQueue}
              </button>
            </div>
          )}
          <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 4 }}>
            {chat.queue.map((q, i) => (
              <li key={q.id} data-testid="chatbot-queued-item" data-status={q.status} style={{ ...chipStatic, display: "flex", gap: 6, borderRadius: 8, alignItems: "center" }}>
                <span aria-hidden style={{ color: "#5B6270", minWidth: 18 }}>{i + 1}.</span>
                {editing?.id === q.id ? (
                  <>
                    <input
                      data-testid="chatbot-queued-edit-input"
                      aria-label={`${t.edit} ${q.text}`}
                      value={editing.text}
                      onChange={(e) => setEditing({ id: q.id, text: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void saveEdit();
                        if (e.key === "Escape") setEditing(null);
                      }}
                      style={{ flex: 1, font: "inherit", fontSize: 12 }}
                    />
                    <button type="button" data-testid="chatbot-queued-save" style={linkButton} onClick={() => void saveEdit()}>
                      {t.save}
                    </button>
                    <button type="button" style={linkButton} onClick={() => setEditing(null)}>
                      {t.cancel}
                    </button>
                  </>
                ) : (
                  <>
                    <span data-testid="chatbot-queued-text" style={{ flex: 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {q.text || q.attachments.map((a) => `📎 ${a.name}`).join(" ")}
                    </span>
                    <span style={{ fontSize: 11, color: "#5B6270" }}>{q.status === "sending" ? t.sending : t.waiting}</span>
                    {q.status === "queued" && (
                      <>
                        <button type="button" data-testid="chatbot-queued-edit" aria-label={`${t.edit} ${q.text}`} style={linkButton} onClick={() => setEditing({ id: q.id, text: q.text })}>
                          ✎
                        </button>
                        <button type="button" data-testid="chatbot-queued-remove" aria-label={`${t.remove} ${q.text}`} style={linkButton} onClick={() => { void chat.dequeue(q.id); setQueueFull(false); }}>
                          ×
                        </button>
                      </>
                    )}
                  </>
                )}
              </li>
            ))}
          </ol>
          {queueFull && <span role="alert" style={{ fontSize: 12, color: "#D64545" }}>{t.queueFull}</span>}
        </div>
      )}

      <form onSubmit={submit} style={{ display: "flex", gap: 8, padding: 10, borderTop: "1px solid #E6E8EC" }}>
        {chat.project?.features.attachments && (
          <>
            <input ref={fileRef} type="file" hidden onChange={(e) => void onFile(e.target.files?.[0])} data-testid="chatbot-file" />
            <button type="button" aria-label={t.attach} title={t.attach} style={ghostButton} onClick={() => fileRef.current?.click()} disabled={uploading}>
              📎
            </button>
          </>
        )}
        <textarea
          data-testid="chatbot-input"
          aria-label={t.placeholder}
          placeholder={t.placeholder}
          value={input}
          rows={1}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          style={{ flex: 1, resize: "none", padding: "8px 10px", border: "1px solid #E6E8EC", borderRadius: 8, font: "inherit" }}
        />
        {chat.busy && (
          <button type="button" data-testid="chatbot-stop" onClick={() => void chat.stop()} style={{ ...primaryButton, background: "#5B6270" }}>
            {t.stop}
          </button>
        )}
        <button
          type="submit"
          data-testid="chatbot-send"
          style={{ ...primaryButton, background: primary }}
          disabled={chat.authRequired || (!input.trim() && !pending.length)}
        >
          {t.send}
        </button>
      </form>
    </section>
  );
}

function TurnView({
  turn,
  t,
  primary,
  onAction,
  onReply,
}: {
  turn: ChatTurn;
  t: (typeof TEXT)[keyof typeof TEXT];
  primary: string;
  onAction: (a: ChatAction) => void;
  onReply: (text: string) => void;
}) {
  return (
    <div data-testid={`chatbot-turn-${turn.role}`} data-status={turn.status} style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: turn.role === "user" ? "flex-end" : "flex-start" }}>
      <Bubble role={turn.role} primary={primary}>
        {turn.text || (turn.status === "streaming" ? "…" : "")}
        {turn.attachments?.length ? <div style={{ fontSize: 12, opacity: 0.8 }}>{turn.attachments.map((a) => `📎 ${a.name}`).join("  ")}</div> : null}
        {turn.status === "cancelled" && <div style={{ fontSize: 12, opacity: 0.7 }}>{t.stopped}</div>}
        {turn.status === "interrupted" && <div style={{ fontSize: 12, color: "#C77700" }}>{t.interrupted}</div>}
        {turn.status === "error" && <div role="alert" style={{ fontSize: 12, color: "#D64545" }}>{turn.error ?? t.failedAnswer}</div>}
      </Bubble>
      {turn.citations?.length ? <Sources citations={turn.citations} label={t.sources} /> : null}
      {turn.actions?.map((a, i) =>
        a.type === "suggest_replies" ? (
          <div key={i} style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {a.replies.map((r) => (
              <button key={r} type="button" style={chipButton} onClick={() => onReply(r)}>
                {r}
              </button>
            ))}
          </div>
        ) : (
          <button key={i} type="button" style={chipButton} onClick={() => onAction(a)} data-testid="chatbot-action">
            {a.label ?? (a.type === "navigate" ? `→ ${a.to}` : a.command)}
          </button>
        ),
      )}
    </div>
  );
}

function Sources({ citations, label }: { citations: Citation[]; label: string }) {
  return (
    <details data-testid="chatbot-sources" style={{ fontSize: 12, maxWidth: "85%" }}>
      <summary style={{ cursor: "pointer", color: "#5B6270" }}>
        {label} ({citations.length})
      </summary>
      <ol style={{ margin: "6px 0 0", paddingLeft: 18 }}>
        {citations.map((c) => (
          <li key={c.index} value={c.index}>
            {c.url && /^https?:\/\//.test(c.url) ? (
              <a href={c.url} target="_blank" rel="noopener noreferrer">
                {c.title}
              </a>
            ) : (
              <strong>{c.title}</strong>
            )}
            <div style={{ color: "#5B6270" }}>{c.snippet}</div>
          </li>
        ))}
      </ol>
    </details>
  );
}

function Bubble({ role, primary = "#2F6FEB", children }: { role: "user" | "assistant"; primary?: string; children: ReactNode }) {
  const mine = role === "user";
  return (
    <div
      style={{
        maxWidth: "85%",
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
        padding: "8px 12px",
        borderRadius: 12,
        background: mine ? primary : "#F7F8FA",
        color: mine ? "#fff" : "#1A1D23",
        border: mine ? "none" : "1px solid #E6E8EC",
      }}
    >
      {children}
    </div>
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

const menuItem: CSSProperties = { background: "none", border: "none", textAlign: "left", padding: "6px 8px", borderRadius: 6, cursor: "pointer", font: "inherit", fontSize: 13 };
const ghostButton: CSSProperties = { background: "transparent", border: "1px solid #E6E8EC", borderRadius: 8, padding: "4px 10px", cursor: "pointer", font: "inherit", fontSize: 12 };
const primaryButton: CSSProperties = { color: "#fff", border: "none", borderRadius: 8, padding: "8px 14px", cursor: "pointer", font: "inherit", fontWeight: 600 };
const chipButton: CSSProperties = { background: "#fff", border: "1px solid #E6E8EC", borderRadius: 999, padding: "4px 10px", cursor: "pointer", font: "inherit", fontSize: 12 };
const chipStatic: CSSProperties = { border: "1px solid #E6E8EC", borderRadius: 999, padding: "2px 8px", fontSize: 12 };
const linkButton: CSSProperties = { background: "none", border: "none", cursor: "pointer", padding: 0, font: "inherit" };
