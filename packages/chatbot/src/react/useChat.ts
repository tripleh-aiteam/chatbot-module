import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChatClient,
  ChatbotError,
  type AttachmentRef,
  type ChatAction,
  type ChatClientOptions,
  type Citation,
  type ProjectInfo,
} from "../client/index.js";

export interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  citations?: Citation[];
  actions?: ChatAction[];
  attachments?: AttachmentRef[];
  status: "streaming" | "complete" | "cancelled" | "error";
  error?: string;
}

/** A message typed while an answer was still streaming. Sent in order once the current answer finishes. */
export interface QueuedMessage {
  id: string;
  text: string;
  attachments: AttachmentRef[];
}

/** Default most messages that can wait in the queue (excess sends are refused, not dropped silently). */
export const DEFAULT_MAX_QUEUE = 10;

export interface UseChatOptions extends ChatClientOptions {
  /** How many messages may wait while an answer streams (default 10; 0 disables queueing). */
  maxQueue?: number;
  /** Remember the conversation id in localStorage so a reload continues it (default true). */
  persistConversation?: boolean;
  /** Use the streaming endpoint (default true). */
  stream?: boolean;
  /** Sent with every request; keep it non-sensitive. */
  context?: () => Record<string, unknown> | undefined;
  /**
   * Called when the server needs a new sign-in (401). Show your sign-in / session refresh here; after it, the user
   * presses Reconnect. Unsent text is kept, never re-sent automatically.
   */
  onAuthRequired?: () => void;
}

export interface UseChat {
  project: ProjectInfo | null;
  projectError: string | null;
  turns: ChatTurn[];
  busy: boolean;
  /** Messages waiting to be sent, oldest first. Only sent one at a time, in order, on the same conversation. */
  queue: QueuedMessage[];
  /** Remove one waiting message (it was never sent). */
  dequeue: (id: string) => void;
  /** Remove every waiting message. */
  clearQueue: () => void;
  conversationId: string | null;
  /** True after a 401: the session ended. Nothing is retried until reconnect(). */
  authRequired: boolean;
  /** The message that was not sent because of the 401 (to put back in the input). */
  unsentText: string | null;
  /** Get a fresh token from the host and reload. Does NOT re-send anything. */
  reconnect: () => Promise<boolean>;
  /** Mark unsentText as handled (the panel moved it into the input). */
  takeUnsent: () => void;
  /**
   * Sends now when idle; while an answer is streaming the message is queued instead (returns "queued").
   * Returns "full" when the queue is full and "ignored" for empty text.
   */
  send: (text: string, attachments?: AttachmentRef[]) => Promise<"sent" | "queued" | "full" | "ignored">;
  /** Stops the answer being generated now. Queued messages stay and continue afterwards. */
  stop: () => void;
  reset: () => void;
  upload: (file: File) => Promise<AttachmentRef>;
  client: ChatClient;
}

let seq = 0;
const localId = () => `local-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export function useChat(options: UseChatOptions): UseChat {
  const { baseUrl, projectId, userId, persistConversation = true, stream = true } = options;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const usesTokens = !!options.getToken;

  const client = useMemo(
    () =>
      new ChatClient({
        baseUrl,
        projectId,
        userId,
        fetch: optionsRef.current.fetch,
        headers: () => optionsRef.current.headers?.() ?? {},
        getToken: usesTokens ? (o) => optionsRef.current.getToken?.(o) : undefined,
      }),
    [baseUrl, projectId, userId, usesTokens],
  );

  const storageKey = `triple-h-chatbot:${projectId}:${userId ?? "anonymous"}:conversation`;
  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [unsentText, setUnsentText] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const queueRef = useRef<QueuedMessage[]>([]);
  const busyRef = useRef(false); // synchronous guard: two quick sends never start two generations
  const conversationRef = useRef<string | null>(null);
  const maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
  const updateQueue = (next: QueuedMessage[]) => {
    queueRef.current = next;
    setQueue(next);
  };

  const needAuth = useCallback(() => {
    setAuthRequired(true);
    optionsRef.current.onAuthRequired?.();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setProject(null);
    setProjectError(null);
    setTurns([]);
    setConversationId(null);
    conversationRef.current = null;
    client
      .project()
      .then(async (info) => {
        if (cancelled) return;
        setProject(info);
        const saved = persistConversation && typeof localStorage !== "undefined" ? localStorage.getItem(storageKey) : null;
        if (!saved) return;
        try {
          const history = await client.messages(saved);
          if (cancelled) return;
          setConversationId(saved);
          conversationRef.current = saved;
          setTurns(
            history
              .filter((m) => m.role !== "system")
              .map((m) => ({
                id: m.id,
                role: m.role as "user" | "assistant",
                text: m.content,
                citations: m.citations,
                attachments: m.attachments,
                status: m.status === "interrupted" ? "cancelled" : m.status === "error" ? "error" : "complete",
              })),
          );
        } catch (e) {
          if (cancelled) return;
          if (e instanceof ChatbotError && e.authRequired) return needAuth(); // keep the saved id; reconnect reloads it
          if (e instanceof ChatbotError && e.forbidden) return setProjectError(e.message);
          localStorage.removeItem(storageKey); // the server no longer has it (for example memory mode restarted)
        }
      })
      .catch((e: Error) => !cancelled && setProjectError(e.message));
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, [client, storageKey, persistConversation, reloadKey, needAuth]);

  const rememberConversation = useCallback(
    (id: string) => {
      setConversationId(id);
      conversationRef.current = id;
      if (persistConversation && typeof localStorage !== "undefined") localStorage.setItem(storageKey, id);
    },
    [persistConversation, storageKey],
  );

  const patchTurn = (id: string, patch: Partial<ChatTurn>) =>
    setTurns((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));

  const runTurn = useCallback(
    async (message: string, attachments: AttachmentRef[]) => {
      busyRef.current = true;
      const userTurn: ChatTurn = { id: localId(), role: "user", text: message, attachments, status: "complete" };
      const answer: ChatTurn = { id: localId(), role: "assistant", text: "", status: "streaming" };
      setTurns((prev) => [...prev, userTurn, answer]);
      setBusy(true);
      const controller = new AbortController();
      abortRef.current = controller;
      const request = {
        conversationId: conversationRef.current ?? undefined,
        message,
        attachmentIds: attachments.map((a) => a.id),
        context: optionsRef.current.context?.(),
      };
      try {
        if (stream) {
          const result = await client.stream(
            request,
            {
              onStart: (d) => rememberConversation(d.conversationId),
              onCitations: (citations) => patchTurn(answer.id, { citations }),
              onToken: (_d, full) => patchTurn(answer.id, { text: full }),
              onAction: (a) => setTurns((prev) => prev.map((t) => (t.id === answer.id ? { ...t, actions: [...(t.actions ?? []), a] } : t))),
            },
            controller.signal,
          );
          patchTurn(answer.id, {
            text: result.text,
            status: result.finishReason === "cancelled" ? "cancelled" : "complete",
          });
        } else {
          const res = await client.send(request);
          rememberConversation(res.conversationId);
          patchTurn(answer.id, {
            text: res.message.content,
            citations: res.message.citations,
            actions: res.actions,
            status: "complete",
          });
        }
      } catch (e) {
        if (e instanceof ChatbotError && e.authRequired) {
          // Nothing was generated (identity is checked before any work). Do not retry: keep the text for the user.
          setTurns((prev) => prev.filter((t) => t.id !== answer.id && t.id !== userTurn.id));
          setUnsentText(message);
          needAuth();
        } else {
          const msg = e instanceof ChatbotError ? e.message : "Something went wrong.";
          patchTurn(answer.id, { status: "error", error: msg });
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
        abortRef.current = null;
      }
    },
    [client, rememberConversation, stream, needAuth],
  );

  const send = useCallback(
    async (text: string, attachments: AttachmentRef[] = []): Promise<"sent" | "queued" | "full" | "ignored"> => {
      const message = text.trim();
      if (!message && !attachments.length) return "ignored";
      if (busyRef.current || queueRef.current.length || authRequired) {
        // Like a terminal assistant: keep typing while it answers. Never sent in parallel; order is kept.
        if (queueRef.current.length >= maxQueue) return "full";
        updateQueue([...queueRef.current, { id: localId(), text: message, attachments }]);
        return "queued";
      }
      await runTurn(message, attachments);
      return "sent";
    },
    [runTurn, maxQueue, authRequired],
  );

  // Drain the queue one message at a time, only when idle, signed in and the project is loaded.
  useEffect(() => {
    if (busy || busyRef.current || authRequired || !project || !queue.length) return;
    const [next, ...rest] = queue;
    updateQueue(rest);
    void runTurn(next.text, next.attachments);
  }, [busy, authRequired, project, queue, runTurn]);

  const dequeue = useCallback((id: string) => updateQueue(queueRef.current.filter((q) => q.id !== id)), []);
  const clearQueue = useCallback(() => updateQueue([]), []);

  const reconnect = useCallback(async () => {
    let ok = false;
    try {
      ok = await client.refreshToken();
    } catch {
      ok = false;
    }
    if (ok) {
      setAuthRequired(false);
      setReloadKey((k) => k + 1); // reload project + saved conversation with the new token
    }
    return ok;
  }, [client]);

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    updateQueue([]); // a new chat never receives messages typed for the old one
    setTurns([]);
    setConversationId(null);
    conversationRef.current = null;
    if (typeof localStorage !== "undefined") localStorage.removeItem(storageKey);
  }, [storageKey]);

  const upload = useCallback((file: File) => client.uploadAttachment(file, file.name), [client]);

  const takeUnsent = useCallback(() => setUnsentText(null), []);

  return { project, projectError, turns, busy, queue, dequeue, clearQueue, conversationId, authRequired, unsentText, reconnect, takeUnsent, send, stop, reset, upload, client };
}
