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

export interface UseChatOptions extends ChatClientOptions {
  /** Remember the conversation id in localStorage so a reload continues it (default true). */
  persistConversation?: boolean;
  /** Use the streaming endpoint (default true). */
  stream?: boolean;
  /** Sent with every request; keep it non-sensitive. */
  context?: () => Record<string, unknown> | undefined;
}

export interface UseChat {
  project: ProjectInfo | null;
  projectError: string | null;
  turns: ChatTurn[];
  busy: boolean;
  conversationId: string | null;
  send: (text: string, attachments?: AttachmentRef[]) => Promise<void>;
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

  const client = useMemo(
    () =>
      new ChatClient({
        baseUrl,
        projectId,
        userId,
        fetch: optionsRef.current.fetch,
        headers: () => optionsRef.current.headers?.() ?? {},
      }),
    [baseUrl, projectId, userId],
  );

  const storageKey = `triple-h-chatbot:${projectId}:${userId ?? "anonymous"}:conversation`;
  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProject(null);
    setProjectError(null);
    setTurns([]);
    setConversationId(null);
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
        } catch {
          localStorage.removeItem(storageKey); // the server no longer has it (for example memory mode restarted)
        }
      })
      .catch((e: Error) => !cancelled && setProjectError(e.message));
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, [client, storageKey, persistConversation]);

  const rememberConversation = useCallback(
    (id: string) => {
      setConversationId(id);
      if (persistConversation && typeof localStorage !== "undefined") localStorage.setItem(storageKey, id);
    },
    [persistConversation, storageKey],
  );

  const patchTurn = (id: string, patch: Partial<ChatTurn>) =>
    setTurns((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));

  const send = useCallback(
    async (text: string, attachments: AttachmentRef[] = []) => {
      const message = text.trim();
      if ((!message && !attachments.length) || busy) return;
      const userTurn: ChatTurn = { id: localId(), role: "user", text: message, attachments, status: "complete" };
      const answer: ChatTurn = { id: localId(), role: "assistant", text: "", status: "streaming" };
      setTurns((prev) => [...prev, userTurn, answer]);
      setBusy(true);
      const controller = new AbortController();
      abortRef.current = controller;
      const request = {
        conversationId: conversationId ?? undefined,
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
        const msg = e instanceof ChatbotError ? e.message : "Something went wrong.";
        patchTurn(answer.id, { status: "error", error: msg });
      } finally {
        setBusy(false);
        abortRef.current = null;
      }
    },
    [busy, client, conversationId, rememberConversation, stream],
  );

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    setTurns([]);
    setConversationId(null);
    if (typeof localStorage !== "undefined") localStorage.removeItem(storageKey);
  }, [storageKey]);

  const upload = useCallback((file: File) => client.uploadAttachment(file, file.name), [client]);

  return { project, projectError, turns, busy, conversationId, send, stop, reset, upload, client };
}
