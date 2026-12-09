/**
 * useChat — React state for one conversation, driven by the SERVER's message queue.
 *
 * The browser keeps no queue of its own. Every message is submitted to the server (with an idempotency key generated
 * before sending), and the hook shows the server's authoritative snapshot: pending messages in order, the answer being
 * generated, pause state, and failed or interrupted messages waiting for a decision. Live tokens come from the
 * conversation's event stream; a dropped connection reconnects and resynchronizes from a snapshot (it never stops or
 * repeats an answer). Several tabs on one conversation see the same state.
 *
 * Old async results never touch the current view: every callback checks a generation number that changes with the
 * project, user, or conversation.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChatClient,
  ChatbotError,
  applyToken,
  newId,
  type AttachmentRef,
  type ChatAction,
  type ChatClientOptions,
  type Citation,
  type Conversation,
  type ConversationEvent,
  type ExportFormat,
  type Message,
  type ProjectInfo,
  type QueueItem,
  type QueueSnapshot,
  type WatchStatus,
} from "../client/index.js";

export interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  citations?: Citation[];
  actions?: ChatAction[];
  attachments?: AttachmentRef[];
  /** cancelled: stopped by the user; interrupted: the outcome is unknown (for example a server restart). */
  status: "streaming" | "complete" | "cancelled" | "interrupted" | "error";
  error?: string;
  /** True when a backup model answered because the main one was unavailable (2.7). */
  fallback?: boolean;
}

/** A message waiting to be answered: from the server's queue, or still being sent ("sending"). */
export interface QueuedMessage {
  id: string;
  text: string;
  attachments: AttachmentRef[];
  /** Submission order (server-assigned; 0 while sending). */
  position: number;
  status: "sending" | "queued";
  /** Server item (absent while sending). Its version is needed for edit and remove. */
  item?: QueueItem;
}

/** Default most messages that can wait (the server enforces its own limit, also 10 by default). */
export const DEFAULT_MAX_QUEUE = 10;

export interface UseChatOptions extends ChatClientOptions {
  /** Client-side limit on waiting messages (default 10). The server's limit (QueueSnapshot.limit) always applies. */
  maxQueue?: number;
  /** Remember the conversation id in localStorage so a reload continues it, queue included (default true). */
  persistConversation?: boolean;
  /** @deprecated since 2.2: answers always stream through the server's queue. Ignored. */
  stream?: boolean;
  /** Sent with every message; keep it non-sensitive. */
  context?: () => Record<string, unknown> | undefined;
  /**
   * Called when the server needs a new sign-in (401). Show your sign-in / session refresh here; after it, the user
   * presses Reconnect. Unsent text is kept, never re-sent automatically.
   */
  onAuthRequired?: () => void;
}

export type SendResult = "sent" | "queued" | "full" | "ignored" | "auth_required" | "failed";

/** deleted: gone (also when it was already gone); failed / auth_required: nothing changed; ignored: no conversation. */
export type DeleteResult = "deleted" | "failed" | "auth_required" | "ignored";

export type NoticeKind =
  | "reset_failed"
  | "conflict"
  | "error"
  | "deleted"
  | "deleted_elsewhere"
  | "delete_failed"
  | "export_failed"
  | "branch_failed"
  | "rename_failed"
  | "open_failed";

/**
 * Result of editing a sent message or asking for a new answer (both create a new branch; the original is unchanged).
 * needs_decision: the original still has `pending` waiting messages; call again with sourcePending "keep" or "cancel".
 */
export type BranchOutcome =
  | { status: "sent" | "queued"; conversationId: string }
  | { status: "needs_decision"; pending: number }
  | { status: "failed" | "auth_required" | "ignored"; conversationId?: string };

export interface UseChat {
  project: ProjectInfo | null;
  projectError: string | null;
  turns: ChatTurn[];
  /** An answer is being generated in this conversation (by any tab). */
  busy: boolean;
  /** Messages waiting, in submission order. */
  queue: QueuedMessage[];
  /** The server's queue state: idle, running, or paused (with a reason). */
  queueState: QueueSnapshot["state"];
  pauseReason?: QueueSnapshot["pauseReason"];
  pauseMessage?: string;
  /** Failed or interrupted messages waiting for Retry or Skip. */
  attention: QueueItem[];
  /** The server's limit on waiting messages. */
  queueLimit: number;
  /** False in memory demo mode: the queue is lost when the server stops. */
  durable: boolean;
  /** Live connection to the conversation's events. */
  connection: WatchStatus | "idle";
  /** A message about something that went wrong outside a turn (clear with dismissNotice). English text. */
  notice: string | null;
  /**
   * What the notice is about, so a UI can show its own (translated) text: `reset_failed` (New chat could not cancel
   * the previous conversation's waiting messages; they stay there), `conflict` (the message changed or already
   * started; the list was refreshed), `deleted` (this tab deleted the conversation), `deleted_elsewhere` (another tab
   * or a retention policy deleted it), `delete_failed` / `export_failed` (nothing changed), `error` (the server's message).
   */
  noticeKind: NoticeKind | null;
  dismissNotice: () => void;
  conversationId: string | null;
  /** True after a 401: the session ended. Nothing is sent or resumed until reconnect(). */
  authRequired: boolean;
  /** The message that was not sent because of the 401 (to put back in the input). */
  unsentText: string | null;
  /** Get a fresh token from the host and reload. Does NOT re-send or resume anything. */
  reconnect: () => Promise<boolean>;
  takeUnsent: () => void;
  /** Submit a message. While an answer is generated it waits in the server's queue ("queued"). */
  send: (text: string, attachments?: AttachmentRef[]) => Promise<SendResult>;
  /** Stop the answer being generated (partial text kept) and pause the queue. */
  stop: () => Promise<void>;
  /** Continue a paused queue (skips failed or interrupted messages that wait for a decision). */
  resume: () => Promise<void>;
  /** Answer a failed or interrupted message again (a new attempt). */
  retry: (itemId: string) => Promise<void>;
  /** Leave a failed or interrupted message as it is and continue. */
  skip: (itemId: string) => Promise<void>;
  /** Change a waiting message. Returns false if it already started or changed elsewhere. */
  editQueued: (itemId: string, text: string) => Promise<boolean>;
  /** Remove one waiting message (it is never answered). */
  dequeue: (itemId: string) => Promise<void>;
  /** Remove every waiting message shown here. */
  clearQueue: () => Promise<void>;
  /** Start a new conversation. Waiting messages of the old one are cancelled there (never moved). Nothing is deleted. */
  reset: () => Promise<void>;
  /**
   * Export the current conversation (attachment files are not included). Returns the file name and text for a
   * download, or null when it failed (see notice) or there is no conversation yet.
   */
  exportConversation: (format: ExportFormat) => Promise<{ filename: string; contentType: string; text: string } | null>;
  /**
   * Delete the current conversation for good (ask the user to confirm first). The view is cleared and reconnecting
   * stops; a new conversation starts only when the user sends the next message. Different from reset (New chat).
   */
  deleteConversation: () => Promise<DeleteResult>;
  /** An export or deletion is in progress (disable the controls). */
  lifecycleBusy: "exporting" | "deleting" | null;
  /** The current conversation's title and branch origin (null before the first message). */
  conversation: Conversation | null;
  /** Show one of your conversations (its queue and answers continue as before). Returns false if it is not available. */
  openConversation: (conversationId: string) => Promise<boolean>;
  /**
   * Edit one of your sent messages: a NEW conversation is created with the messages before it, and the edited text
   * is sent there. The current conversation is not changed and stays in the list.
   */
  editMessage: (messageId: string, text: string, opts?: { sourcePending?: "keep" | "cancel" }) => Promise<BranchOutcome>;
  /** Ask for a new answer to the question before `answerMessageId`, in a NEW branch (the earlier answer stays). */
  regenerate: (answerMessageId: string, opts?: { sourcePending?: "keep" | "cancel" }) => Promise<BranchOutcome>;
  /** Rename the current conversation. */
  renameConversation: (title: string) => Promise<boolean>;
  /** A branch is being created. */
  branching: boolean;
  upload: (file: File) => Promise<AttachmentRef>;
  client: ChatClient;
}

const EMPTY: QueueSnapshot = { conversationId: "", state: "idle", version: -1, limit: DEFAULT_MAX_QUEUE, pending: [], attention: [], durable: true };

export function useChat(options: UseChatOptions): UseChat {
  const { baseUrl, projectId, userId, persistConversation = true } = options;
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
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const messagesRef = useRef<Message[]>([]);
  messagesRef.current = messages;
  const [snapshot, setSnapshot] = useState<QueueSnapshot>(EMPTY);
  const [live, setLive] = useState<{ messageId: string; text: string; citations?: Citation[] } | null>(null);
  const [actions, setActions] = useState<Record<string, ChatAction[]>>({});
  const [sending, setSending] = useState<QueuedMessage[]>([]);
  const [connection, setConnection] = useState<WatchStatus | "idle">("idle");
  const [authRequired, setAuthRequired] = useState(false);
  const [unsentText, setUnsentText] = useState<string | null>(null);
  const [noticeState, setNoticeState] = useState<{ kind: NoticeKind; text: string } | null>(null);
  const setNotice = useCallback((text: string | null, kind: NoticeKind = "error") => setNoticeState(text ? { kind, text } : null), []);
  const [lifecycleBusy, setLifecycleBusy] = useState<"exporting" | "deleting" | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [conversationInfo, setConversationInfo] = useState<Conversation | null>(null);
  const [branching, setBranching] = useState(false);

  // generation: changes with project/user/conversation; async results of an older generation are dropped
  const gen = useRef(0);
  const conversationRef = useRef<string | null>(null);
  const snapshotRef = useRef<QueueSnapshot>(EMPTY);
  const sendingRef = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const creating = useRef<Promise<string> | null>(null);
  /** The conversation this tab is deleting (its own deletion event must not read "deleted elsewhere"). */
  const deletingRef = useRef<string | null>(null);

  const needAuth = useCallback(() => {
    setAuthRequired(true);
    optionsRef.current.onAuthRequired?.();
  }, []);

  const applySnapshot = useCallback((s: QueueSnapshot, g: number) => {
    if (g !== gen.current || s.conversationId !== conversationRef.current) return;
    if (s.version < snapshotRef.current.version && snapshotRef.current.conversationId === s.conversationId) return; // older
    snapshotRef.current = s;
    setSnapshot(s);
    if (s.active?.messageId) {
      const { messageId, text } = s.active;
      setLive((cur) => (cur?.messageId === messageId && cur.text.length >= text.length ? cur : { messageId, text, citations: cur?.messageId === messageId ? cur.citations : undefined }));
    }
  }, []);

  const loadMessages = useCallback(
    async (cid: string, g: number) => {
      try {
        const list = await client.messages(cid);
        if (g === gen.current && cid === conversationRef.current) setMessages(list.filter((m) => m.role !== "system"));
      } catch (e) {
        if (g !== gen.current) return;
        if (e instanceof ChatbotError && e.authRequired) needAuth();
      }
    },
    [client, needAuth],
  );

  const switchTo = useCallback(
    (cid: string | null) => {
      gen.current++;
      conversationRef.current = cid;
      snapshotRef.current = { ...EMPTY, conversationId: cid ?? "" };
      setConversationId(cid);
      setMessages([]);
      setSnapshot(snapshotRef.current);
      setLive(null);
      setActions({});
      setConversationInfo(null);
      if (persistConversation && typeof localStorage !== "undefined") {
        if (cid) localStorage.setItem(storageKey, cid);
        else localStorage.removeItem(storageKey);
      }
    },
    [persistConversation, storageKey],
  );

  // project + saved conversation
  useEffect(() => {
    let cancelled = false;
    gen.current++;
    creating.current = null;
    setProject(null);
    setProjectError(null);
    conversationRef.current = null;
    setConversationId(null);
    setMessages([]);
    setSnapshot(EMPTY);
    snapshotRef.current = EMPTY;
    client
      .project()
      .then(async (info) => {
        if (cancelled) return;
        setProject(info);
        const saved = persistConversation && typeof localStorage !== "undefined" ? localStorage.getItem(storageKey) : null;
        if (!saved) return;
        try {
          await client.queue(saved); // ownership check (404 when it is not ours any more)
          if (cancelled) return;
          switchTo(saved);
        } catch (e) {
          if (cancelled) return;
          if (e instanceof ChatbotError && e.authRequired) return needAuth(); // keep the saved id; reconnect reloads it
          if (e instanceof ChatbotError && e.forbidden) return setProjectError(e.message);
          if (e instanceof ChatbotError && e.status === 404) localStorage.removeItem(storageKey);
        }
      })
      .catch((e: Error) => !cancelled && setProjectError(e.message));
    return () => {
      cancelled = true;
    };
  }, [client, storageKey, persistConversation, reloadKey, needAuth, switchTo]);

  // live events of the current conversation (reconnects on its own; stops on 401)
  useEffect(() => {
    if (!conversationId || authRequired) return;
    const g = gen.current;
    void loadMessages(conversationId, g);
    client.getConversation(conversationId).then(
      (c) => g === gen.current && c.id === conversationRef.current && setConversationInfo(c),
      () => undefined,
    );
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    let lastVersion = -1;
    const reloadSoon = () => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => void loadMessages(conversationId, g), 30);
    };
    const onEvent = (e: ConversationEvent) => {
      if (g !== gen.current) return;
      switch (e.event) {
        case "snapshot":
          applySnapshot(e.data, g);
          if (e.data.version !== lastVersion) {
            lastVersion = e.data.version;
            reloadSoon();
          }
          break;
        case "run.started":
          setLive({ messageId: e.data.messageId, text: "" });
          reloadSoon();
          break;
        case "run.token":
          setLive((cur) => {
            const base = cur?.messageId === e.data.messageId ? cur : { messageId: e.data.messageId, text: "" };
            const next = applyToken(base.text, e.data.offset, e.data.delta);
            return next === null || next === base.text ? base : { ...base, text: next };
          });
          break;
        case "run.citations":
          setLive((cur) => (cur?.messageId === e.data.messageId ? { ...cur, citations: e.data.citations } : { messageId: e.data.messageId, text: "", citations: e.data.citations }));
          break;
        case "run.action":
          setActions((a) => ({ ...a, [e.data.messageId]: [...(a[e.data.messageId] ?? []), e.data.action] }));
          break;
        case "run.finished":
          reloadSoon();
          break;
        case "conversation.deleted":
          // deleted in another tab or by retention: clear the view; nothing starts until the user sends again
          if (e.data.conversationId === conversationRef.current) {
            switchTo(null);
            if (deletingRef.current === e.data.conversationId) setNotice("The conversation was deleted.", "deleted");
            else setNotice("This conversation was deleted (in another tab or window, or by the retention policy).", "deleted_elsewhere");
          }
          break;
      }
    };
    const w = client.watch(conversationId, {
      onEvent,
      onStatus: (st) => g === gen.current && setConnection(st),
      onAuthRequired: () => g === gen.current && needAuth(),
      onError: (e) => {
        if (g !== gen.current) return;
        if (e.status === 404 && conversationRef.current === conversationId) {
          switchTo(null);
          setNotice("This conversation no longer exists (it was deleted).", "deleted_elsewhere");
        } else setNotice(e.message);
      },
    });
    // while messages wait, refresh the owner's authorization now and then (the server starts queued messages only
    // while it is valid); a host whose session ended gets the Reconnect state instead
    const keepAuthorized = setInterval(() => {
      if (g !== gen.current || (!snapshotRef.current.pending.length && !snapshotRef.current.active)) return;
      client.queue(conversationId).then(
        (s) => applySnapshot(s, g),
        (e) => e instanceof ChatbotError && e.authRequired && g === gen.current && needAuth(),
      );
    }, 60_000);
    return () => {
      w.close();
      clearTimeout(reloadTimer);
      clearInterval(keepAuthorized);
      setConnection("idle");
    };
  }, [client, conversationId, authRequired, loadMessages, applySnapshot, needAuth, switchTo, setNotice]);

  /** Run submissions one after another (keeps the user's submission order). */
  const serial = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.current.then(fn, fn);
    chain.current = next.catch(() => undefined);
    return next;
  }, []);

  const ensureConversation = useCallback(async (): Promise<string> => {
    if (conversationRef.current) return conversationRef.current;
    if (!creating.current) {
      const key = newId(); // idempotent: a retried request returns the same conversation
      const g0 = gen.current;
      creating.current = client
        .createConversation(undefined, key)
        .then((c) => {
          // a late answer after a switch of account, project or conversation must not take over the new view
          if (g0 === gen.current) switchTo(c.id);
          return c.id;
        })
        .finally(() => {
          creating.current = null;
        });
    }
    return creating.current;
  }, [client, switchTo]);

  const handleError = useCallback(
    (e: unknown, g: number): "auth_required" | "failed" => {
      if (g !== gen.current) return "failed";
      if (e instanceof ChatbotError && e.authRequired) {
        needAuth();
        return "auth_required";
      }
      setNotice(e instanceof ChatbotError ? e.message : "Something went wrong.");
      return "failed";
    },
    [needAuth],
  );

  const send = useCallback(
    async (text: string, attachments: AttachmentRef[] = []): Promise<SendResult> => {
      const message = text.trim();
      if (!message && !attachments.length) return "ignored";
      if (authRequired) return "auth_required";
      const s = snapshotRef.current;
      const limit = Math.min(optionsRef.current.maxQueue ?? DEFAULT_MAX_QUEUE, s.limit);
      const busyNow = !!s.active || s.state !== "idle" || s.pending.length > 0 || sendingRef.current > 0;
      if (busyNow && s.pending.length + sendingRef.current >= limit) return "full";
      const local: QueuedMessage = { id: newId(), text: message, attachments, position: 0, status: "sending" };
      sendingRef.current++;
      setSending((l) => [...l, local]);
      return serial(async (): Promise<SendResult> => {
        let g = gen.current;
        try {
          const cid = await ensureConversation();
          g = gen.current;
          const res = await client.submit(cid, {
            clientSubmissionId: local.id, // generated before sending: retries can never create a second answer
            message,
            attachmentIds: attachments.map((a) => a.id),
            context: optionsRef.current.context?.(),
          });
          applySnapshot(res.snapshot, g);
          return busyNow ? "queued" : "sent";
        } catch (e) {
          if (e instanceof ChatbotError && e.code === "queue_full") return "full";
          const r = handleError(e, g);
          if (r === "auth_required" && g === gen.current) setUnsentText(message);
          return r;
        } finally {
          sendingRef.current--;
          setSending((l) => l.filter((x) => x.id !== local.id));
        }
      });
    },
    [authRequired, serial, ensureConversation, client, applySnapshot, handleError],
  );

  /** A queue operation on the current conversation, with its resulting snapshot applied. */
  const op = useCallback(
    async (fn: (cid: string) => Promise<unknown>): Promise<boolean> => {
      const cid = conversationRef.current;
      if (!cid) return false;
      const g = gen.current;
      try {
        const r = (await fn(cid)) as Record<string, unknown> | undefined;
        if (r && "snapshot" in r) applySnapshot(r.snapshot as QueueSnapshot, g);
        else if (r && "pending" in r) applySnapshot(r as unknown as QueueSnapshot, g);
        else if (g === gen.current) client.queue(cid).then((s) => applySnapshot(s, g), () => undefined);
        return true;
      } catch (e) {
        if (e instanceof ChatbotError && e.status === 409 && g === gen.current) {
          setNotice(e.message, "conflict");
          client.queue(cid).then((s) => applySnapshot(s, g), () => undefined);
          return false;
        }
        handleError(e, g);
        return false;
      }
    },
    [client, applySnapshot, handleError],
  );

  const findItem = (id: string) => [...snapshotRef.current.pending, ...snapshotRef.current.attention].find((i) => i.id === id);
  const stop = useCallback(async () => void (await op((cid) => client.stopQueue(cid))), [op, client]);
  const resume = useCallback(async () => void (await op((cid) => client.resumeQueue(cid))), [op, client]);
  const retry = useCallback(
    async (id: string) => {
      const it = findItem(id);
      if (it) await op((cid) => client.retryQueued(cid, id, it.version));
    },
    [op, client],
  );
  const skip = useCallback(
    async (id: string) => {
      const it = findItem(id);
      if (it) await op((cid) => client.skipQueued(cid, id, it.version));
    },
    [op, client],
  );
  const editQueued = useCallback(
    async (id: string, text: string) => {
      const it = findItem(id);
      if (!it || !text.trim()) return false;
      return op((cid) => client.editQueued(cid, id, text.trim(), it.version));
    },
    [op, client],
  );
  const dequeue = useCallback(
    async (id: string) => {
      const it = findItem(id);
      if (it) await op((cid) => client.removeQueued(cid, id, it.version));
    },
    [op, client],
  );
  const clearQueue = useCallback(async () => {
    const upTo = snapshotRef.current.pending.at(-1)?.position;
    if (upTo !== undefined) await op((cid) => client.clearQueue(cid, upTo));
  }, [op, client]);

  const reset = useCallback(async () => {
    const old = conversationRef.current;
    const upTo = snapshotRef.current.pending.at(-1)?.position;
    switchTo(null); // the new conversation starts empty; nothing typed for the old one moves here
    if (!old || upTo === undefined) return;
    const g = gen.current;
    try {
      await client.clearQueue(old, upTo);
    } catch (e) {
      if (g !== gen.current) return;
      if (e instanceof ChatbotError && e.authRequired) needAuth();
      setNotice(
        `Messages still waiting in the previous conversation could not be cancelled (${e instanceof ChatbotError ? e.message : "network error"}). ` +
          "They stay in that conversation (never in this one); open it again to remove them.",
        "reset_failed",
      );
    }
  }, [client, switchTo, needAuth]);

  const exportConversation = useCallback(
    async (format: ExportFormat) => {
      const cid = conversationRef.current;
      if (!cid) return null;
      const g = gen.current;
      setLifecycleBusy("exporting");
      try {
        const out = await client.exportConversation(cid, format);
        return g === gen.current ? out : null;
      } catch (e) {
        if (g !== gen.current) return null;
        if (e instanceof ChatbotError && e.authRequired) needAuth();
        else setNotice(`The export failed: ${e instanceof ChatbotError ? e.message : "network error"}`, "export_failed");
        return null;
      } finally {
        if (g === gen.current) setLifecycleBusy(null);
      }
    },
    [client, needAuth, setNotice],
  );

  const deleteConversation = useCallback(async (): Promise<DeleteResult> => {
    const cid = conversationRef.current;
    if (!cid) return "ignored";
    const g = gen.current;
    setLifecycleBusy("deleting");
    deletingRef.current = cid;
    try {
      await client.deleteConversation(cid);
    } catch (e) {
      const gone = e instanceof ChatbotError && e.status === 404; // already gone: the outcome the user asked for
      if (!gone) {
        if (g === gen.current) {
          setLifecycleBusy(null);
          if (e instanceof ChatbotError && e.authRequired) needAuth();
          else setNotice(`The conversation was not deleted: ${e instanceof ChatbotError ? e.message : "network error"}`, "delete_failed");
        }
        deletingRef.current = null;
        return e instanceof ChatbotError && e.authRequired ? "auth_required" : "failed";
      }
    }
    deletingRef.current = null;
    // switchTo bumps the generation: late results of the deleted conversation can no longer touch the view
    if (g === gen.current && conversationRef.current === cid) {
      switchTo(null);
      setNotice("The conversation was deleted.", "deleted");
    }
    setLifecycleBusy(null);
    return "deleted";
  }, [client, needAuth, setNotice, switchTo]);

  const openConversation = useCallback(
    async (cid: string) => {
      if (cid === conversationRef.current) return true;
      const g = gen.current;
      try {
        await client.queue(cid); // ownership check
      } catch (e) {
        if (g !== gen.current) return false;
        if (e instanceof ChatbotError && e.authRequired) needAuth();
        else setNotice(`That conversation could not be opened: ${e instanceof ChatbotError ? e.message : "network error"}`, "open_failed");
        return false;
      }
      if (g !== gen.current) return false;
      switchTo(cid);
      setNoticeState(null);
      return true;
    },
    [client, needAuth, setNotice, switchTo],
  );

  const branchFrom = useCallback(
    async (fromMessageId: string, kind: "edit" | "regenerate", text: string | null, sourcePending?: "keep" | "cancel"): Promise<BranchOutcome> => {
      const cid = conversationRef.current;
      if (!cid) return { status: "ignored" };
      if (authRequired) return { status: "auth_required" };
      if (text !== null && !text.trim()) return { status: "ignored" };
      const g = gen.current;
      setBranching(true);
      try {
        let r;
        try {
          r = await client.branchConversation(cid, { fromMessageId, kind, sourcePending });
        } catch (e) {
          if (g !== gen.current) return { status: "failed" };
          if (e instanceof ChatbotError && e.code === "source_has_pending") return { status: "needs_decision", pending: snapshotRef.current.pending.length };
          if (e instanceof ChatbotError && e.authRequired) {
            needAuth();
            return { status: "auth_required" };
          }
          setNotice(`The branch could not be created: ${e instanceof ChatbotError ? e.message : "network error"}. Nothing was changed.`, "branch_failed");
          return { status: "failed" };
        }
        if (g !== gen.current) return { status: "failed" };
        switchTo(r.conversation.id);
        setConversationInfo(r.conversation);
        const res = await send(text ?? r.source.content, r.source.attachments);
        if (res === "sent" || res === "queued") return { status: res, conversationId: r.conversation.id };
        return { status: res === "auth_required" ? "auth_required" : "failed", conversationId: r.conversation.id };
      } finally {
        setBranching(false);
      }
    },
    [authRequired, client, needAuth, setNotice, switchTo, send],
  );

  const editMessage = useCallback(
    (messageId: string, text: string, opts: { sourcePending?: "keep" | "cancel" } = {}) => branchFrom(messageId, "edit", text, opts.sourcePending),
    [branchFrom],
  );

  const regenerate = useCallback(
    (answerMessageId: string, opts: { sourcePending?: "keep" | "cancel" } = {}): Promise<BranchOutcome> => {
      const list = messagesRef.current;
      const at = list.findIndex((m) => m.id === answerMessageId);
      const question = at > 0 ? [...list.slice(0, at)].reverse().find((m) => m.role === "user") : undefined;
      if (!question) return Promise.resolve({ status: "ignored" });
      return branchFrom(question.id, "regenerate", null, opts.sourcePending);
    },
    [branchFrom],
  );

  const renameConversation = useCallback(
    async (title: string) => {
      const cid = conversationRef.current;
      if (!cid || !title.trim()) return false;
      const g = gen.current;
      try {
        const c = await client.renameConversation(cid, title);
        if (g === gen.current) setConversationInfo(c);
        return true;
      } catch (e) {
        if (g !== gen.current) return false;
        if (e instanceof ChatbotError && e.authRequired) needAuth();
        else setNotice(`The conversation was not renamed: ${e instanceof ChatbotError ? e.message : "network error"}`, "rename_failed");
        return false;
      }
    },
    [client, needAuth, setNotice],
  );

  const reconnect = useCallback(async () => {
    // Ask the host for a fresh token (if it supplies tokens), then check with the server that the caller is accepted
    // again: this works the same for token hosts and for cookie/demo hosts. Nothing is sent or resumed here.
    let ok = false;
    try {
      await client.refreshToken();
      await client.me();
      ok = true;
    } catch {
      ok = false;
    }
    if (ok) {
      setAuthRequired(false);
      setReloadKey((k) => k + 1); // reload project + saved conversation with the new token (nothing is resumed)
    }
    return ok;
  }, [client]);

  const upload = useCallback((file: File) => client.uploadAttachment(file, file.name), [client]);
  const takeUnsent = useCallback(() => setUnsentText(null), []);
  const dismissNotice = useCallback(() => setNotice(null), []);

  const turns = useMemo(() => {
    const errors = new Map<string, string>();
    for (const i of snapshot.attention) if (i.answerMessageId && i.error) errors.set(i.answerMessageId, i.error.message);
    return messages.map((m): ChatTurn => {
      const isLive = !!live && live.messageId === m.id && m.status === "streaming";
      const text = isLive && live!.text.length >= m.content.length ? live!.text : m.content;
      return {
        id: m.id,
        role: m.role as "user" | "assistant",
        text,
        citations: m.citations ?? (isLive ? live!.citations : undefined),
        actions: actions[m.id] ?? m.actions,
        attachments: m.attachments,
        status: m.status ?? "complete",
        fallback: m.answeredBy?.fallback || undefined,
        error: m.status === "error" ? (errors.get(m.id) ?? "This answer failed.") : m.status === "interrupted" ? errors.get(m.id) : undefined,
      };
    });
  }, [messages, live, actions, snapshot.attention]);

  const queue = useMemo((): QueuedMessage[] => {
    // The live event stream often shows the server's item before the submit request returns: a local "sending"
    // entry is hidden as soon as the server has the item with the same clientSubmissionId (never shown twice).
    const known = new Set([...snapshot.pending, ...snapshot.attention, ...(snapshot.active ? [snapshot.active.item] : [])].map((i) => i.clientSubmissionId));
    return [
      ...snapshot.pending.map((i): QueuedMessage => ({ id: i.id, text: i.content, attachments: [], position: i.position, status: "queued", item: i })),
      ...sending.filter((l) => !known.has(l.id)),
    ];
  }, [snapshot.pending, snapshot.attention, snapshot.active, sending]);

  return {
    project,
    projectError,
    turns,
    busy: !!snapshot.active,
    queue,
    queueState: snapshot.state,
    pauseReason: snapshot.pauseReason,
    pauseMessage: snapshot.pauseMessage,
    attention: snapshot.attention,
    queueLimit: Math.min(options.maxQueue ?? DEFAULT_MAX_QUEUE, snapshot.limit),
    durable: snapshot.durable,
    connection,
    notice: noticeState?.text ?? null,
    noticeKind: noticeState?.kind ?? null,
    dismissNotice,
    conversationId,
    authRequired,
    unsentText,
    reconnect,
    takeUnsent,
    send,
    stop,
    resume,
    retry,
    skip,
    editQueued,
    dequeue,
    clearQueue,
    reset,
    exportConversation,
    deleteConversation,
    lifecycleBusy,
    conversation: conversationInfo,
    openConversation,
    editMessage,
    regenerate,
    renameConversation,
    branching,
    upload,
    client,
  };
}
