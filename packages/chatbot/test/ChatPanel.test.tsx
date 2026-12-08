/**
 * The React panel against the REAL reference server (in-process, on a random port): queue, Stop/Resume, failure
 * recovery, edit/remove, New chat and account switching all use the server's queue contract, not a mock of it.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ChatPanel } from "../src/react/index";
import { project as projectConfig, testApp } from "../../server/test/helpers";
import { ProviderError, type ChatProvider } from "../../server/src/providers/index";
import type { Storage } from "../../server/src/storage/types";

interface Call {
  query: string;
  conversationId: string;
  release: () => void;
  failWith: (e: Error) => void;
}

/** A provider whose answers wait until the test releases (or fails) them. */
function gatedProvider() {
  const calls: Call[] = [];
  const provider: ChatProvider = {
    kind: "gated",
    async *stream(input, signal) {
      let release!: () => void;
      let failWith!: (e: Error) => void;
      const gate = new Promise<void>((res, rej) => {
        release = res;
        failWith = rej;
      });
      calls.push({ query: input.query, conversationId: input.conversationId, release, failWith });
      yield { type: "text", delta: `answer to ${input.query}` };
      if (input.query.includes("[actions]")) {
        yield { type: "action", action: { type: "navigate", to: "/reports", label: "Open reports" } };
        yield { type: "action", action: { type: "ui_command", command: "open_settings", label: "Settings" } };
        yield { type: "action", action: { type: "ui_command", command: "not_registered", label: "Unknown tool" } };
        return;
      }
      await Promise.race([gate, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
      if (signal.aborted) return;
      yield { type: "text", delta: " (done)" };
    },
  };
  return { provider, calls };
}

let app: FastifyInstance;
let storage: Storage;
let base: string;
const g = gatedProvider();

beforeAll(async () => {
  const t = await testApp({
    projects: [projectConfig({ greeting: { en: "Hello from the demo" }, rag: { kind: "none" }, rateLimitPerMinute: 10_000 })] /* every test shares one IP */,
    providerFor: () => g.provider,
    queue: { tickMs: 20 },
  });
  app = t.app;
  storage = t.storage;
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(async () => {
  await app.close();
});
afterEach(async () => {
  cleanup();
  localStorage.clear();
  // release anything still waiting so the next test starts from a quiet server
  for (const c of g.calls) c.release();
  await sleep(50);
  g.calls.length = 0;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let users = 0;
const freshUser = () => `panel-user-${++users}`;

async function type(text: string) {
  fireEvent.change(screen.getByTestId("chatbot-input"), { target: { value: text } });
  await act(async () => {
    fireEvent.click(screen.getByTestId("chatbot-send"));
  });
}
const queries = () => g.calls.map((c) => c.query);
const assistantStatuses = () => screen.queryAllByTestId("chatbot-turn-assistant").map((e) => e.getAttribute("data-status"));
async function waitCalls(n: number) {
  await waitFor(() => expect(g.calls.length).toBe(n), { timeout: 4000 });
}

function panel(userId: string, extra: Record<string, unknown> = {}) {
  return <ChatPanel baseUrl={base} projectId="demo" userId={userId} {...extra} />;
}

describe("ChatPanel with the server queue", () => {
  it("shows the greeting and memory badge, streams an answer and remembers the conversation", async () => {
    const user = freshUser();
    render(panel(user));
    expect(await screen.findByText("Hello from the demo")).toBeTruthy();
    expect(screen.getByTestId("chatbot-persistence").textContent).toMatch(/not saved/);
    await type("What is the answer?");
    await waitCalls(1);
    await waitFor(() => expect(screen.getByTestId("chatbot-turn-assistant").textContent).toContain("answer to What is the answer?"));
    await act(async () => g.calls[0].release());
    await waitFor(() => expect(assistantStatuses()).toEqual(["complete"]), { timeout: 4000 });
    expect(screen.getByTestId("chatbot-turn-assistant").textContent).toContain("(done)");
    expect(localStorage.getItem(`triple-h-chatbot:demo:${user}:conversation`)).toBeTruthy();
  });

  it("messages typed while an answer is generated wait on the server and are answered one at a time, in order", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await type("first");
    await waitCalls(1);
    await type("second");
    await type("third");
    await waitFor(() => expect(screen.getAllByTestId("chatbot-queued-item").map((e) => e.getAttribute("data-status"))).toEqual(["queued", "queued"]));
    expect(screen.getAllByTestId("chatbot-queued-text").map((e) => e.textContent)).toEqual(["second", "third"]);
    expect(screen.getByTestId("chatbot-queue-count").textContent).toContain("2/10");
    await sleep(100);
    expect(queries()).toEqual(["first"]); // never two at once
    expect(screen.getByTestId("chatbot-stop")).toBeTruthy();

    await act(async () => g.calls[0].release());
    await waitCalls(2);
    expect(queries()).toEqual(["first", "second"]);
    await act(async () => g.calls[1].release());
    await waitCalls(3);
    await act(async () => g.calls[2].release());
    await waitFor(() => expect(assistantStatuses()).toEqual(["complete", "complete", "complete"]), { timeout: 4000 });
    expect(screen.queryByTestId("chatbot-queue")).toBeNull();
    expect(screen.getAllByTestId("chatbot-turn-user").map((e) => e.textContent)).toEqual(["first", "second", "third"]);
  });

  it("edit changes what is answered; a removed message is never answered", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await type("first");
    await waitCalls(1);
    await type("edit me");
    await type("drop me");
    await waitFor(() => expect(screen.getAllByTestId("chatbot-queued-item").map((e) => e.getAttribute("data-status"))).toEqual(["queued", "queued"]));

    await act(async () => {
      fireEvent.click(screen.getByLabelText("Remove drop me"));
    });
    fireEvent.click(screen.getByLabelText("Edit edit me"));
    fireEvent.change(screen.getByTestId("chatbot-queued-edit-input"), { target: { value: "edited" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-queued-save"));
    });
    await waitFor(() => expect(screen.getAllByTestId("chatbot-queued-text").map((e) => e.textContent)).toEqual(["edited"]));

    await act(async () => g.calls[0].release());
    await waitCalls(2);
    await act(async () => g.calls[1].release());
    await sleep(200);
    expect(queries()).toEqual(["first", "edited"]);
  });

  it("Stop keeps the partial answer as stopped, pauses waiting messages, and only Resume continues", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await type("long one");
    await waitCalls(1);
    await type("next");
    await waitFor(() => expect(screen.getByTestId("chatbot-turn-assistant").textContent).toContain("answer to long one"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-stop"));
    });
    await waitFor(() => expect(screen.getByTestId("chatbot-paused").getAttribute("data-reason")).toBe("stopped"), { timeout: 4000 });
    await waitFor(() => expect(assistantStatuses()).toEqual(["cancelled"]));
    expect(screen.getByTestId("chatbot-turn-assistant").textContent).toContain("answer to long one");
    await sleep(150);
    expect(queries()).toEqual(["long one"]); // "next" waits

    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-resume"));
    });
    await waitCalls(2);
    expect(queries()).toEqual(["long one", "next"]);
    await waitFor(() => expect(screen.queryByTestId("chatbot-paused")).toBeNull());
  });

  it("a failure pauses the queue and offers Retry and Skip", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await type("breaks");
    await waitCalls(1);
    await type("after");
    await act(async () => g.calls[0].failWith(new ProviderError("secret upstream detail", "upstream_http_500", true)));
    await waitFor(() => expect(screen.getByTestId("chatbot-paused").getAttribute("data-reason")).toBe("failed"), { timeout: 4000 });
    expect(screen.getByTestId("chatbot-attention-item").textContent).toContain("breaks");
    expect(document.body.textContent).not.toContain("secret upstream detail");

    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-retry"));
    });
    await waitCalls(2);
    expect(queries()).toEqual(["breaks", "breaks"]); // an explicit retry, not an automatic one
    await act(async () => g.calls[1].failWith(new ProviderError("x", "upstream_http_500", true)));
    await waitFor(() => expect(screen.getByTestId("chatbot-skip")).toBeTruthy(), { timeout: 4000 });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-skip"));
    });
    await waitCalls(3);
    expect(queries()).toEqual(["breaks", "breaks", "after"]);
  });

  it("New chat cancels the old conversation's waiting messages on the server", async () => {
    const user = freshUser();
    render(panel(user));
    await screen.findByText("Hello from the demo");
    await type("first");
    await waitCalls(1);
    const oldCid = g.calls[0].conversationId;
    await type("orphan");
    await waitFor(() => expect(screen.getByTestId("chatbot-queued-item").getAttribute("data-status")).toBe("queued"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-new-chat"));
    });
    await waitFor(() => expect(screen.queryByTestId("chatbot-queue")).toBeNull());
    await act(async () => g.calls[0].release());
    await sleep(250);
    expect(queries()).toEqual(["first"]); // "orphan" was cancelled, not answered in the background
    const snap = await storage.queue.snapshot({ tenantId: "demo", projectId: "demo", subject: `demo:${user}` }, oldCid, { maxPending: 10 });
    expect(snap.pending).toEqual([]);
  });

  it("if New chat cannot cancel the old waiting messages, it says so and the new conversation stays empty", async () => {
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST" && /\/queue\/clear$/.test(String(url))) return new Response(JSON.stringify({ error: { code: "unavailable", message: "down" } }), { status: 503 });
      return fetch(url, init);
    }) as typeof fetch;
    render(panel(freshUser(), { fetch: fetchImpl }));
    await screen.findByText("Hello from the demo");
    await type("first");
    await waitCalls(1);
    await type("left behind");
    await waitFor(() => expect(screen.getByTestId("chatbot-queued-item").getAttribute("data-status")).toBe("queued"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-new-chat"));
    });
    expect((await screen.findByTestId("chatbot-notice")).textContent).toMatch(/could not be cancelled/);
    expect(screen.queryByTestId("chatbot-queue")).toBeNull(); // nothing moved into the new conversation
    expect(screen.queryAllByTestId("chatbot-turn-user")).toHaveLength(0);
  });

  it("navigation and tool actions appear as buttons and run only on click, through the host's handlers", async () => {
    const navigated: string[] = [];
    const tools: string[] = [];
    render(
      panel(freshUser(), {
        onAction: (a: { type: string; to?: string }) => (a.type === "navigate" ? (navigated.push(a.to!), true) : false),
        commands: { open_settings: () => void tools.push("open_settings") },
      }),
    );
    await screen.findByText("Hello from the demo");
    await type("[actions] show me");
    await waitFor(() => expect(screen.getAllByTestId("chatbot-action").map((b) => b.textContent)).toEqual(["Open reports", "Settings", "Unknown tool"]), { timeout: 4000 });
    expect([navigated, tools]).toEqual([[], []]); // nothing ran on its own
    const [nav, settings, unknown] = screen.getAllByTestId("chatbot-action");
    fireEvent.click(nav);
    fireEvent.click(settings);
    fireEvent.click(unknown); // no handler registered: nothing happens
    expect(navigated).toEqual(["/reports"]);
    expect(tools).toEqual(["open_settings"]);
  });

  it("switching account drops the old account's late events (no cross-account text)", async () => {
    const view = render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await type("private question");
    await waitCalls(1);
    view.rerender(panel(freshUser()));
    await waitFor(() => expect(screen.queryAllByTestId("chatbot-turn-user")).toHaveLength(0));
    await act(async () => g.calls[0].release()); // the old account's answer finishes now
    await sleep(250);
    expect(document.body.textContent).not.toContain("private question");
    expect(document.body.textContent).not.toContain("answer to");
  });

  it("after a 401 the text stays in the input, nothing is re-sent, and Reconnect itself sends nothing", async () => {
    let failSubmit = true;
    const posts: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === "POST" && /\/queue$/.test(u)) {
        posts.push(JSON.parse(String(init.body)).message);
        if (failSubmit) return new Response(JSON.stringify({ error: { code: "token_expired", message: "expired" } }), { status: 401 });
      }
      return fetch(url, init);
    }) as typeof fetch;
    let tokenCalls = 0;
    render(panel(freshUser(), { fetch: fetchImpl, onAuthRequired: () => tokenCalls++ }));
    await screen.findByText("Hello from the demo");
    await type("needs auth");
    expect(await screen.findByTestId("chatbot-auth-required")).toBeTruthy();
    await waitFor(() => expect((screen.getByTestId("chatbot-input") as HTMLTextAreaElement).value).toBe("needs auth"));
    await sleep(100);
    expect(posts).toEqual(["needs auth"]); // no automatic repeat
    expect(g.calls).toHaveLength(0);
    expect(tokenCalls).toBeGreaterThan(0);

    failSubmit = false;
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-reconnect"));
    });
    await waitFor(() => expect(screen.queryByTestId("chatbot-auth-required")).toBeNull());
    expect(posts).toEqual(["needs auth"]); // reconnect sends nothing
    await type("needs auth");
    await waitCalls(1); // only because the user pressed Send
    expect(posts).toEqual(["needs auth", "needs auth"]);
  });
});

describe("ChatPanel conversation export and deletion", () => {
  const convKey = (user: string) => `triple-h-chatbot:demo:${user}:conversation`;
  async function openMenu(root: ReturnType<typeof within> | typeof screen = screen) {
    await waitFor(() => expect((root.getByTestId("chatbot-conversation-menu") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(root.getByTestId("chatbot-conversation-menu"));
  }

  it("New chat and Delete are distinct; the menu is disabled until there is a conversation", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    expect((screen.getByTestId("chatbot-conversation-menu") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("chatbot-new-chat").textContent).not.toMatch(/delete/i);
    expect(screen.getByTestId("chatbot-new-chat").getAttribute("title")).toMatch(/is kept/i);
  });

  it("exports JSON and Markdown of the current conversation through onExport", async () => {
    const files: { filename: string; contentType: string; text: string }[] = [];
    render(panel(freshUser(), { onExport: (f: (typeof files)[number]) => (files.push(f), true) }));
    await screen.findByText("Hello from the demo");
    await type("export me");
    await waitCalls(1);
    await act(async () => g.calls[0].release());
    await waitFor(() => expect(assistantStatuses()).toEqual(["complete"]), { timeout: 4000 });

    await openMenu();
    expect(screen.getByTestId("chatbot-conversation-actions").textContent).toMatch(/file contents are not included/i);
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-export-json"));
    });
    await waitFor(() => expect(files).toHaveLength(1));
    expect(files[0].filename).toMatch(/^chatbot-conversation-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.json$/);
    const doc = JSON.parse(files[0].text);
    expect(doc.messages.map((m: { content: string }) => m.content)).toEqual(["export me", "answer to export me (done)"]);
    expect(await screen.findByTestId("chatbot-exported")).toBeTruthy();

    await openMenu();
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-export-markdown"));
    });
    await waitFor(() => expect(files).toHaveLength(2));
    expect(files[1].filename).toMatch(/\.md$/);
    expect(files[1].text).toContain("export me");
  });

  it("delete asks for confirmation; Cancel keeps it; Confirm clears the view and stops queued answers", async () => {
    const user = freshUser();
    render(panel(user));
    await screen.findByText("Hello from the demo");
    await type("running");
    await waitCalls(1);
    await type("waiting in queue");
    await waitFor(() => expect(screen.getAllByTestId("chatbot-queued-item")).toHaveLength(1));
    const cid = localStorage.getItem(convKey(user));
    expect(cid).toBeTruthy();

    await openMenu();
    fireEvent.click(screen.getByTestId("chatbot-delete-conversation"));
    expect(screen.getByTestId("chatbot-delete-dialog").textContent).toMatch(/cannot be undone/i);
    expect(document.activeElement).toBe(screen.getByTestId("chatbot-delete-cancel")); // the safe choice has focus
    fireEvent.click(screen.getByTestId("chatbot-delete-cancel"));
    expect(screen.queryByTestId("chatbot-delete-dialog")).toBeNull();
    expect(screen.getAllByTestId("chatbot-turn-user")).toHaveLength(1);

    await openMenu();
    fireEvent.click(screen.getByTestId("chatbot-delete-conversation"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-delete-confirm"));
    });
    await waitFor(() => expect(screen.getByTestId("chatbot-deleted").getAttribute("data-kind")).toBe("deleted"));
    expect(screen.queryByTestId("chatbot-delete-dialog")).toBeNull();
    expect(screen.queryAllByTestId("chatbot-turn-user")).toHaveLength(0);
    expect(screen.queryByTestId("chatbot-queue")).toBeNull();
    expect(localStorage.getItem(convKey(user))).not.toBe(cid);
    await sleep(150);
    expect(queries()).toEqual(["running"]); // the queued message was never answered
    const r = await fetch(`${base}/v1/projects/demo/conversations/${cid}/messages`, { headers: { "x-chatbot-user": user } });
    expect(r.status).toBe(404);
    // a new conversation only starts when the user sends something
    expect((screen.getByTestId("chatbot-conversation-menu") as HTMLButtonElement).disabled).toBe(true);
  });

  it("another tab showing the same conversation is told it was deleted and clears its view", async () => {
    const user = freshUser();
    const first = render(panel(user));
    await screen.findByText("Hello from the demo");
    await type("shared between tabs");
    await waitCalls(1);
    await act(async () => g.calls[0].release());
    await waitFor(() => expect(assistantStatuses()).toEqual(["complete"]), { timeout: 4000 });

    const second = render(panel(user));
    const tabA = within(first.container);
    const tabB = within(second.container);
    await waitFor(() => expect(tabB.getAllByTestId("chatbot-turn-user")).toHaveLength(1));

    await openMenu(tabA);
    fireEvent.click(tabA.getByTestId("chatbot-delete-conversation"));
    await act(async () => {
      fireEvent.click(tabA.getByTestId("chatbot-delete-confirm"));
    });
    await waitFor(() => expect(tabA.getByTestId("chatbot-deleted").getAttribute("data-kind")).toBe("deleted"));
    await waitFor(() => expect(tabB.getByTestId("chatbot-deleted").getAttribute("data-kind")).toBe("deleted_elsewhere"), { timeout: 4000 });
    expect(tabB.queryAllByTestId("chatbot-turn-user")).toHaveLength(0);
  });

  it("speaks Korean and can hide the controls", async () => {
    render(panel(freshUser(), { language: "ko" }));
    await screen.findByText("Hello from the demo");
    await type("한국어");
    await waitCalls(1);
    await openMenu();
    expect(screen.getByTestId("chatbot-delete-conversation").textContent).toMatch(/삭제/);
    cleanup();
    render(panel(freshUser(), { conversationControls: false }));
    await screen.findByText("Hello from the demo");
    expect(screen.queryByTestId("chatbot-conversation-menu")).toBeNull();
  });
});
