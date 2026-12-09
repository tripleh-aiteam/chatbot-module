/**
 * The React panel against the REAL reference server (in-process, on a random port): queue, Stop/Resume, failure
 * recovery, edit/remove, New chat and account switching all use the server's queue contract, not a mock of it.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ChatPanel } from "../src/react/index";
import { project as projectConfig, seedShared, testApp } from "../../server/test/helpers";
import { ProviderError, type ChatProvider } from "../../server/src/providers/index";
import type { Storage } from "../../server/src/storage/types";

interface Call {
  query: string;
  conversationId: string;
  release: () => void;
  failWith: (e: Error) => void;
}

const MD_ANSWER = "## Plan\n\n**Bold** step with `code`.\n\n| Item | Qty |\n|:--|--:|\n| Kettle | 2 |\n\n```ts\nconst total = 2;\n```\n\n<script>window.__pwned = 1</script> [bad](javascript:alert(1)) ![logo](https://cdn.example.com/x.png)";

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
      if (input.query.includes("[md]")) {
        yield { type: "text", delta: MD_ANSWER };
        return;
      }
      yield { type: "text", delta: `answer to ${input.query}` };
      if (input.query.includes("[backup]")) {
        // what the provider chain sends when a fallback answers (2.7)
        yield { type: "route", provider: "backup", model: "b", index: 1, fallback: true, skipped: [{ index: 0, reason: "upstream_unavailable" }] };
        yield { type: "text", delta: "from the backup" };
        return;
      }
      if (input.query.includes("[desk]")) {
        // proposals for the "desk" project, which declares its pages and tools (2.8): the server drops the last two
        yield { type: "action", action: { type: "navigate", to: "/reports" } };
        yield { type: "action", action: { type: "ui_command", command: "open_settings", params: { tab: "privacy" } } };
        yield { type: "action", action: { type: "navigate", to: "/admin", label: "Admin" } };
        yield { type: "action", action: { type: "ui_command", command: "not_registered", label: "Unknown tool" } };
        return;
      }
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
    projects: [
      projectConfig({ greeting: { en: "Hello from the demo" }, rag: { kind: "none" }, rateLimitPerMinute: 10_000 }) /* every test shares one IP */,
      projectConfig({
        id: "desk",
        name: "Desk",
        greeting: { en: "Hello from the desk" },
        rag: { kind: "none" },
        rateLimitPerMinute: 10_000,
        app: {
          menu: [{ id: "reports", label: "Reports", path: "/reports" }],
          tools: [{ name: "open_settings", label: "Open settings", description: "Open the settings panel.", run: "client", confirm: true, params: { tab: { type: "string", enum: ["general", "privacy"] } } }],
        },
      }),
    ],
    providerFor: () => g.provider,
    queue: { tickMs: 20 },
  });
  app = t.app;
  storage = t.storage;
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(async () => {
  // a stream from the last test can still be open; without this, close() waits for it and the hook times out
  app.server.closeAllConnections();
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
    expect(screen.getAllByTestId("chatbot-turn-user").map((e) => within(e).getByTestId("chatbot-message-text").textContent)).toEqual(["first", "second", "third"]);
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
    // 2.8: each click is re-checked by the server first, so the handlers run a moment later
    await waitFor(() => expect(navigated).toEqual(["/reports"]));
    await waitFor(() => expect(tools).toEqual(["open_settings"]));
    await sleep(200);
    expect([navigated, tools]).toEqual([["/reports"], ["open_settings"]]); // nothing else ran
  });

  it("an answer from a backup model says so; a normal answer does not", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await type("[backup] hello");
    await waitFor(() => expect(screen.getByTestId("chatbot-answered-by-backup").textContent).toMatch(/backup model/), { timeout: 4000 });
    await type("[actions] again");
    await waitFor(() => expect(screen.getAllByTestId("chatbot-action").length).toBeGreaterThan(0), { timeout: 4000 });
    expect(screen.getAllByTestId("chatbot-answered-by-backup")).toHaveLength(1);
  });

  it("with a declared application, only allowed actions appear, and a confirmed tool shows its exact details first", async () => {
    const tools: unknown[] = [];
    const navigated: string[] = [];
    render(
      panel(freshUser(), {
        projectId: "desk",
        onAction: (a: { type: string; to?: string }) => (a.type === "navigate" ? (navigated.push(a.to!), true) : false),
        commands: { open_settings: (params: unknown) => void tools.push(params) },
      }),
    );
    await screen.findByText("Hello from the desk");
    await type("[desk] show me");
    // /admin and the unregistered tool were dropped by the server; labels come from the registry
    await waitFor(() => expect(screen.getAllByTestId("chatbot-action").map((b) => b.textContent)).toEqual(["Reports", "Open settings …"]), { timeout: 4000 });
    const [, settings] = screen.getAllByTestId("chatbot-action");
    fireEvent.click(settings);
    const dialog = await screen.findByTestId("chatbot-action-confirm");
    expect(within(dialog).getByTestId("chatbot-action-params").textContent).toBe("tabprivacy");
    expect(tools).toEqual([]); // nothing runs before confirmation
    fireEvent.click(within(dialog).getByTestId("chatbot-action-cancel"));
    await waitFor(() => expect(screen.queryByTestId("chatbot-action-confirm")).toBeNull());
    expect(tools).toEqual([]);
    fireEvent.click(settings);
    fireEvent.click(within(await screen.findByTestId("chatbot-action-confirm")).getByTestId("chatbot-action-confirm-run"));
    await waitFor(() => expect(tools).toEqual([{ tab: "privacy" }]));
    fireEvent.click(screen.getAllByTestId("chatbot-action")[0]);
    await waitFor(() => expect(navigated).toEqual(["/reports"]));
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

describe("ChatPanel answers, copy, edit and branches, conversation list (2.4)", () => {
  const userTurns = (scope = screen) => scope.queryAllByTestId("chatbot-turn-user").map((e) => within(e).getByTestId("chatbot-message-text").textContent);
  async function answered(text: string, n: number) {
    await type(text);
    await waitCalls(n);
    g.calls[n - 1].release();
    await waitFor(() => expect(assistantStatuses().filter((x) => x === "complete")).toHaveLength(assistantStatuses().length), { timeout: 4000 });
  }

  it("renders answers as safe Markdown (tables, code) and never runs HTML; external images stay blocked", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await type("[md] format please");
    await waitFor(() => expect(assistantStatuses()).toEqual(["complete"]), { timeout: 4000 });
    const answer = screen.getByTestId("chatbot-turn-assistant");
    expect(answer.querySelector("h4")?.textContent).toBe("Plan");
    expect(answer.querySelector("strong")?.textContent).toBe("Bold");
    expect(answer.querySelector("table th")?.textContent).toBe("Item");
    expect(within(answer).getByTestId("chatbot-code-block").textContent).toContain("const total = 2;");
    expect(answer.querySelector("script, img, iframe")).toBeNull();
    expect(answer.querySelector('a[href^="javascript"]')).toBeNull();
    expect(within(answer).getByTestId("chatbot-image-blocked").textContent).toContain("https://cdn.example.com/x.png");
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it("copy says whether it worked: success through the Clipboard API, failure when the browser refuses", async () => {
    const writes: string[] = [];
    const nav = navigator as unknown as { clipboard?: { writeText: (t: string) => Promise<void> } };
    const original = nav.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void writes.push(t) } });
    try {
      render(panel(freshUser()));
      await screen.findByText("Hello from the demo");
      await type("[md] copy me");
      await waitFor(() => expect(assistantStatuses()).toEqual(["complete"]), { timeout: 4000 });
      await act(async () => {
        fireEvent.click(screen.getByTestId("chatbot-copy-code"));
      });
      expect(writes).toEqual(["const total = 2;"]);
      expect(screen.getByTestId("chatbot-copy-code").getAttribute("data-state")).toBe("copied");
      await act(async () => {
        fireEvent.click(screen.getByTestId("chatbot-copy-answer"));
      });
      expect(writes[1]).toContain("| Kettle | 2 |");
      // refused: no Clipboard API permission and no execCommand fallback
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => Promise.reject(new Error("denied")) } });
      const exec = document.execCommand;
      (document as unknown as { execCommand: unknown }).execCommand = () => false;
      await act(async () => {
        fireEvent.click(screen.getByTestId("chatbot-copy-answer"));
      });
      (document as unknown as { execCommand: unknown }).execCommand = exec;
      expect(screen.getByTestId("chatbot-copy-answer").getAttribute("data-state")).toBe("failed");
      expect(screen.getByText(/Copy failed/)).toBeTruthy();
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: original });
    }
  });

  it("editing a sent message creates a branch; the original keeps its history and can be opened again", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await answered("first", 1);
    await answered("second", 2);
    await waitFor(() => expect(userTurns()).toEqual(["first", "second"]));
    await waitFor(() => expect(screen.getAllByTestId("chatbot-edit-message")).toHaveLength(2));
    const originalId = localStorage.getItem(Object.keys(localStorage).find((k) => k.endsWith(":conversation"))!);
    const second = screen.getAllByTestId("chatbot-turn-user")[1];
    fireEvent.click(within(second).getByTestId("chatbot-edit-message"));
    fireEvent.change(screen.getByTestId("chatbot-message-edit-input"), { target: { value: "second, edited" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-message-edit-send"));
    });
    await waitCalls(3);
    expect(queries()[2]).toBe("second, edited");
    g.calls[2].release();
    await waitFor(() => expect(userTurns()).toEqual(["first", "second, edited"]), { timeout: 4000 });
    expect(screen.getByTestId("chatbot-branch-banner").getAttribute("data-kind")).toBe("edit");
    expect(localStorage.getItem(Object.keys(localStorage).find((k) => k.endsWith(":conversation"))!)).not.toBe(originalId);
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-open-original"));
    });
    await waitFor(() => expect(userTurns()).toEqual(["first", "second"]), { timeout: 4000 });
    expect(screen.queryByTestId("chatbot-branch-banner")).toBeNull();
  });

  it("New answer branches at the question; waiting messages need a decision (keep or cancel), never move silently", async () => {
    const user = freshUser();
    render(panel(user));
    await screen.findByText("Hello from the demo");
    await answered("question one", 1);
    await type("held answer");
    await waitCalls(2);
    await type("still waiting");
    await waitFor(() => expect(screen.getAllByTestId("chatbot-queued-item")).toHaveLength(1));
    await act(async () => {
      fireEvent.click(screen.getAllByTestId("chatbot-regenerate")[0]);
    });
    const decision = await screen.findByTestId("chatbot-branch-decision");
    expect(decision.textContent).toMatch(/1 message\(s\) are still waiting/);
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-branch-keep"));
    });
    await waitCalls(3);
    expect(queries()[2]).toBe("question one");
    g.calls[2].release();
    await waitFor(() => expect(screen.getByTestId("chatbot-branch-banner").getAttribute("data-kind")).toBe("regenerate"));
    await waitFor(() => expect(userTurns()).toEqual(["question one"]));
    expect(screen.queryByTestId("chatbot-queue")).toBeNull(); // the branch has no waiting messages of its own
    // the original still holds the waiting message
    // (app.inject: no extra sockets that would keep the test server open)
    const { conversations } = (await app.inject({ url: "/v1/projects/demo/conversations", headers: { "x-chatbot-user": user } })).json();
    const original = conversations.find((c: { branchedFrom?: unknown }) => !c.branchedFrom);
    const q = (await app.inject({ url: `/v1/projects/demo/conversations/${original.id}/queue`, headers: { "x-chatbot-user": user } })).json();
    expect(q.pending.map((i: { content: string }) => i.content)).toEqual(["still waiting"]);
    // tidy up: the kept message would otherwise start after this test's answers are released and wait forever
    await app.inject({ method: "POST", url: `/v1/projects/demo/conversations/${original.id}/queue/clear`, headers: { "x-chatbot-user": user }, payload: {} });
  });

  it("lists, searches, renames and opens conversations", async () => {
    render(panel(freshUser()));
    await screen.findByText("Hello from the demo");
    await answered("about kettles", 1);
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-new-chat"));
    });
    await answered("about trains", 2);
    fireEvent.click(screen.getByTestId("chatbot-conversations-toggle"));
    await waitFor(() => expect(screen.getAllByTestId("chatbot-conversation-item")).toHaveLength(2));
    fireEvent.change(screen.getByTestId("chatbot-conversation-search"), { target: { value: "KETTLE" } });
    await waitFor(() => expect(screen.getAllByTestId("chatbot-conversation-item")).toHaveLength(1), { timeout: 3000 });
    const item = screen.getByTestId("chatbot-conversation-item");
    fireEvent.click(within(item).getByTestId("chatbot-conversation-rename"));
    const box = screen.getByTestId("chatbot-conversation-rename-input");
    fireEvent.change(box, { target: { value: "Kettle research" } });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229, isComposing: true }); // Korean IME still composing: not saved
    expect(screen.queryByTestId("chatbot-conversation-rename-input")).not.toBeNull();
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    await waitFor(() => expect(screen.getByTestId("chatbot-conversation-open").textContent).toContain("Kettle research"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-conversation-open"));
    });
    await waitFor(() => expect(userTurns()).toEqual(["about kettles"]));
    expect(screen.queryByTestId("chatbot-conversations-drawer")).toBeNull();
    expect(screen.getByTestId("chatbot-conversation-title").textContent).toBe("Kettle research");
  });

  it("themes and layouts are attributes on the panel; Enter during IME composition does not send", async () => {
    render(panel(freshUser(), { theme: { mode: "dark", tokens: { primary: "#00AA88" } }, layout: "fullpage", language: "ko" }));
    await screen.findByText("Hello from the demo");
    const root = screen.getByTestId("chatbot-panel");
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(root.getAttribute("data-layout")).toBe("fullpage");
    expect(root.getAttribute("lang")).toBe("ko");
    expect(root.style.getPropertyValue("--thcb-bg")).toBe("#15171C");
    expect(screen.getByTestId("chatbot-conversations")).toBeTruthy(); // full page: the list is a column
    const input = screen.getByTestId("chatbot-input");
    fireEvent.change(input, { target: { value: "한글 입력" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: true });
    await sleep(100);
    expect(g.calls).toHaveLength(0);
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    await waitCalls(1);
  });

  it("the host can replace the empty state, the answer renderer and add a logo", async () => {
    render(
      panel(freshUser(), {
        logo: <span data-testid="host-logo">LOGO</span>,
        components: {
          EmptyState: ({ greeting }: { greeting?: string }) => <div data-testid="host-empty">{greeting} (host)</div>,
          Markdown: ({ text }: { text: string }) => <div data-testid="host-markdown">{text.toUpperCase()}</div>,
        },
      }),
    );
    await waitFor(() => expect(screen.getByTestId("host-empty").textContent).toBe("Hello from the demo (host)"));
    expect(screen.getByTestId("host-logo")).toBeTruthy();
    await type("custom parts");
    await waitCalls(1);
    await act(async () => g.calls[0].release());
    await waitFor(() => expect(assistantStatuses()).toEqual(["complete"]), { timeout: 4000 });
    expect(screen.getByTestId("host-markdown").textContent).toContain("ANSWER TO CUSTOM PARTS");
    expect(screen.queryByTestId("host-empty")).toBeNull();
  });
});

describe("ChatPanel citations (2.5)", () => {
  let citeApp: FastifyInstance;
  let citeBase: string;
  beforeAll(async () => {
    const p = projectConfig({ id: "cite", greeting: { en: "Ask about kettles" }, rag: { kind: "builtin", topK: 2 }, rateLimitPerMinute: 10_000 });
    const provider: ChatProvider = {
      kind: "fixed",
      async *stream() {
        yield { type: "text", delta: "Descale every four weeks [1]. Members get 60 days [4]." };
      },
    };
    const t = await testApp({ projects: [p], providerFor: () => provider, queue: { tickMs: 20 } });
    citeApp = t.app;
    await seedShared(t.storage, p, { sourceId: "guide", title: "Kettle care guide", text: "# Kettle care\n\n## Descaling\n\nDescale every four weeks in hard-water areas.", effectiveAt: "2026-01-01" });
    citeBase = await citeApp.listen({ port: 0, host: "127.0.0.1" });
  });
  afterAll(async () => {
    await citeApp.close();
  });

  it("marks citations that match a source, flags numbers with no source, and shows where each source is", async () => {
    render(<ChatPanel baseUrl={citeBase} projectId="cite" userId={freshUser()} />);
    await screen.findByText("Ask about kettles");
    const input = screen.getByTestId("chatbot-input");
    fireEvent.change(input, { target: { value: "How often should I descale?" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-send"));
    });
    await waitFor(() => expect(assistantStatuses()).toEqual(["complete"]), { timeout: 4000 });
    const marks = screen.getAllByTestId("chatbot-cite");
    expect(marks.map((m) => [m.getAttribute("data-index"), m.getAttribute("data-known"), m.textContent])).toEqual([
      ["1", "true", "[1]"],
      ["4", "false", "[4?]"],
    ]);
    expect(marks[0].getAttribute("title")).toBe("Kettle care guide");
    expect(screen.getByTestId("chatbot-citation-warning").textContent).toContain("[4]");
    expect(screen.getByTestId("chatbot-source-location").textContent).toContain("Kettle care › Descaling · effective 2026-01-01");
  });
});
