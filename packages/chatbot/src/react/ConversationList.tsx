/**
 * The caller's conversations: search (title and message text), open, and rename. Used by ChatPanel (as a column or a
 * drawer) and usable on its own with any ChatClient.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChatbotError, type ChatClient, type Conversation } from "../client/index.js";
import { TEXT, type ChatText } from "./strings.js";

export interface UseConversations {
  conversations: Conversation[];
  loading: boolean;
  error: string | null;
  query: string;
  setQuery: (q: string) => void;
  refresh: () => void;
  rename: (id: string, title: string) => Promise<boolean>;
}

/** List and search the caller's conversations (debounced search; stale answers are dropped). */
export function useConversations(client: ChatClient, opts: { refreshKey?: unknown; debounceMs?: number; limit?: number } = {}): UseConversations {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  const { debounceMs = 250, limit = 50 } = opts;

  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    const t = setTimeout(
      () => {
        client.listConversations({ query, limit }).then(
          (list) => {
            if (mine !== seq.current) return;
            setConversations(list);
            setError(null);
            setLoading(false);
          },
          (e) => {
            if (mine !== seq.current) return;
            setError(e instanceof ChatbotError ? e.message : "network error");
            setLoading(false);
          },
        );
      },
      query ? debounceMs : 0,
    );
    return () => clearTimeout(t);
  }, [client, query, tick, opts.refreshKey, debounceMs, limit]);

  const rename = useCallback(
    async (id: string, title: string) => {
      try {
        const c = await client.renameConversation(id, title);
        setConversations((list) => list.map((x) => (x.id === id ? c : x)));
        return true;
      } catch {
        return false;
      }
    },
    [client],
  );

  return { conversations, loading, error, query, setQuery, refresh: () => setTick((n) => n + 1), rename };
}

export interface ConversationListProps {
  client: ChatClient;
  currentId: string | null;
  onOpen: (id: string) => void;
  /** Called after a rename succeeds (for example to refresh a header). */
  onRenamed?: (c: Conversation) => void;
  language?: "en" | "ko";
  /** Change it to reload the list (for example after a message or a deletion). */
  refreshKey?: unknown;
  onClose?: () => void;
}

export function ConversationList({ client, currentId, onOpen, onRenamed, language = "en", refreshKey, onClose }: ConversationListProps) {
  const t: ChatText = TEXT[language];
  const list = useConversations(client, { refreshKey });
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [failed, setFailed] = useState(false);

  async function save() {
    if (!editing) return;
    const title = editing.title.trim();
    if (!title) return setEditing(null);
    const ok = await list.rename(editing.id, title);
    setFailed(!ok);
    if (ok) {
      const c = list.conversations.find((x) => x.id === editing.id);
      if (c) onRenamed?.({ ...c, title });
      setEditing(null);
    }
  }

  const composing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

  return (
    <nav className="thcb-side" aria-label={t.conversations} data-testid="chatbot-conversations">
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "10px 10px 6px" }}>
        <strong style={{ flex: 1 }}>{t.conversations}</strong>
        {onClose && (
          <button type="button" className="thcb-btn" aria-label={t.closeList} onClick={onClose} data-testid="chatbot-conversations-close">
            ×
          </button>
        )}
      </div>
      <div style={{ padding: "0 10px 8px" }}>
        <input
          type="search"
          data-testid="chatbot-conversation-search"
          aria-label={t.searchConversations}
          placeholder={t.searchConversations}
          value={list.query}
          maxLength={200}
          onChange={(e) => list.setQuery(e.target.value)}
          style={{ width: "100%", padding: "6px 8px" }}
        />
      </div>
      <div role="status" aria-live="polite" className="thcb-muted" style={{ fontSize: 12, padding: "0 12px" }}>
        {list.loading ? t.loadingConversations : list.error ? `${t.listFailed} (${list.error})` : !list.conversations.length ? (list.query ? t.noMatches : t.noConversations) : ""}
        {failed && <span className="thcb-error"> {t.renameFailed}</span>}
      </div>
      <ul style={{ listStyle: "none", margin: 0, padding: "4px 6px 10px", overflowY: "auto", flex: 1 }}>
        {list.conversations.map((c) => {
          const current = c.id === currentId;
          return (
            <li key={c.id} className="thcb-conv" aria-current={current ? "true" : undefined} data-testid="chatbot-conversation-item" data-id={c.id}>
              {editing?.id === c.id ? (
                <input
                  autoFocus
                  data-testid="chatbot-conversation-rename-input"
                  aria-label={t.renameLabel}
                  value={editing.title}
                  maxLength={120}
                  onChange={(e) => setEditing({ id: c.id, title: e.target.value })}
                  onKeyDown={(e) => {
                    if (composing(e)) return;
                    if (e.key === "Enter") void save();
                    if (e.key === "Escape") setEditing(null);
                  }}
                  onBlur={() => void save()}
                  style={{ flex: 1, minWidth: 0, padding: "2px 6px" }}
                />
              ) : (
                <>
                  <button type="button" className="thcb-conv-open" data-testid="chatbot-conversation-open" onClick={() => onOpen(c.id)} title={c.title || t.untitled}>
                    {c.branchedFrom && <span aria-label={t.branchMark}>↳ </span>}
                    {c.title || t.untitled}
                    <span className="thcb-muted" style={{ display: "block", fontSize: 11, fontWeight: 400 }}>
                      {formatWhen(c.updatedAt, language)}
                      {current ? ` · ${t.current}` : ""}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="thcb-link"
                    style={{ textDecoration: "none" }}
                    data-testid="chatbot-conversation-rename"
                    aria-label={`${t.rename}: ${c.title || t.untitled}`}
                    title={t.rename}
                    onClick={() => setEditing({ id: c.id, title: c.title })}
                  >
                    ✎
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function formatWhen(iso: string, language: "en" | "ko"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(language === "ko" ? "ko-KR" : "en-US", { dateStyle: "medium", timeStyle: "short" }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}
