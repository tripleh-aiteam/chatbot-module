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
    queuedHint: "Sent in order after the current answer.",
    queuePaused: "Paused until you reconnect.",
    clearQueue: "Clear",
    queueFull: "The queue is full. Wait for an answer or remove a queued message.",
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
    queuedHint: "현재 답변이 끝나면 순서대로 보냅니다.",
    queuePaused: "다시 연결할 때까지 일시 중지됨.",
    clearQueue: "모두 지우기",
    queueFull: "대기열이 가득 찼습니다. 답변을 기다리거나 대기 중인 메시지를 지우세요.",
  },
} as const;

export function ChatPanel(props: ChatPanelProps) {
  const { title, language = "en", theme, onAction, commands, headerExtra, style, className, ...chatOptions } = props;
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

  // While an answer streams, Enter/Send queues the message (it is sent after the current answer, in order).
  function submit(e?: FormEvent) {
    e?.preventDefault();
    const text = input;
    const files = pending;
    if (!text.trim() && !files.length) return;
    if (!chat.busy && !chat.queue.length && chat.authRequired) return;
    if (chat.queue.length >= (chatOptions.maxQueue ?? 10) && (chat.busy || chat.queue.length)) return setQueueFull(true);
    setQueueFull(false);
    setInput("");
    setPending([]);
    void chat.send(text, files);
  }

  function sendChip(text: string) {
    void chat.send(text).then((r) => setQueueFull(r === "full"));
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
        <button type="button" onClick={chat.reset} style={ghostButton}>
          {t.newChat}
        </button>
        {headerExtra}
      </header>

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
              <strong>
                {t.queued} ({chat.queue.length})
              </strong>
              <span style={{ flex: 1 }}>{chat.authRequired ? t.queuePaused : t.queuedHint}</span>
              <button type="button" data-testid="chatbot-queue-clear" style={linkButton} onClick={() => { chat.clearQueue(); setQueueFull(false); }}>
                {t.clearQueue}
              </button>
            </div>
          )}
          {chat.queue.map((q) => (
            <div key={q.id} data-testid="chatbot-queued-item" style={{ ...chipStatic, display: "flex", gap: 6, borderRadius: 8, alignItems: "center" }}>
              <span style={{ flex: 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {q.text || q.attachments.map((a) => `📎 ${a.name}`).join(" ")}
              </span>
              <button type="button" aria-label={`${t.remove} ${q.text}`} style={linkButton} onClick={() => { chat.dequeue(q.id); setQueueFull(false); }}>
                ×
              </button>
            </div>
          ))}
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
          <button type="button" data-testid="chatbot-stop" onClick={chat.stop} style={{ ...primaryButton, background: "#5B6270" }}>
            {t.stop}
          </button>
        )}
        <button
          type="submit"
          data-testid="chatbot-send"
          style={{ ...primaryButton, background: primary }}
          disabled={(chat.authRequired && !chat.busy) || (!input.trim() && !pending.length)}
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
        {turn.status === "error" && <div role="alert" style={{ fontSize: 12, color: "#D64545" }}>{turn.error}</div>}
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

const ghostButton: CSSProperties = { background: "transparent", border: "1px solid #E6E8EC", borderRadius: 8, padding: "4px 10px", cursor: "pointer", font: "inherit", fontSize: 12 };
const primaryButton: CSSProperties = { color: "#fff", border: "none", borderRadius: 8, padding: "8px 14px", cursor: "pointer", font: "inherit", fontWeight: 600 };
const chipButton: CSSProperties = { background: "#fff", border: "1px solid #E6E8EC", borderRadius: 999, padding: "4px 10px", cursor: "pointer", font: "inherit", fontSize: 12 };
const chipStatic: CSSProperties = { border: "1px solid #E6E8EC", borderRadius: 999, padding: "2px 8px", fontSize: 12 };
const linkButton: CSSProperties = { background: "none", border: "none", cursor: "pointer", padding: 0, font: "inherit" };
