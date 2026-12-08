import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { formatSSE, type ProjectInfo, type StreamEvent } from "../src/protocol/index";
import { ChatPanel } from "../src/react/index";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const project: ProjectInfo = {
  id: "demo",
  name: "Demo Project",
  greeting: { en: "Hello from the demo" },
  features: { streaming: true, rag: true, attachments: false, persistence: { mode: "memory", durable: false } },
  provider: { kind: "mock" },
};

function fakeBackend(events: StreamEvent[]) {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/v1/projects/demo")) return new Response(JSON.stringify(project), { status: 200 });
    if (u.endsWith("/chat/stream")) {
      const wire = events.map(formatSSE).join("");
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(wire));
            c.close();
          },
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("ChatPanel", () => {
  it("shows the greeting and memory-mode badge, then streams an answer with sources and a safe action", async () => {
    const fetchImpl = fakeBackend([
      { event: "start", data: { conversationId: "c1", userMessageId: "u1", messageId: "m1", provider: "mock" } },
      { event: "citations", data: { citations: [{ index: 1, sourceId: "s1", title: "Doc one", snippet: "Snippet one" }] } },
      { event: "token", data: { delta: "The answer " } },
      { event: "token", data: { delta: "is 42 [1]" } },
      { event: "action", data: { action: { type: "navigate", to: "/reports", label: "Open reports" } } },
      { event: "done", data: { messageId: "m1", finishReason: "stop" } },
    ]);
    render(<ChatPanel baseUrl="http://api.test" projectId="demo" userId="u" fetch={fetchImpl} />);

    expect(await screen.findByText("Hello from the demo")).toBeTruthy();
    expect(screen.getByTestId("chatbot-persistence").textContent).toMatch(/not saved/);

    fireEvent.change(screen.getByTestId("chatbot-input"), { target: { value: "What is the answer?" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-send"));
    });

    await waitFor(() => expect(screen.getByTestId("chatbot-turn-assistant").getAttribute("data-status")).toBe("complete"));
    expect(screen.getByTestId("chatbot-turn-assistant").textContent).toContain("The answer is 42 [1]");
    expect(screen.getByTestId("chatbot-sources").textContent).toContain("Doc one");
    expect(screen.getByTestId("chatbot-action").textContent).toBe("Open reports");
    expect(localStorage.getItem("triple-h-chatbot:demo:u:conversation")).toBe("c1");
  });
});

/** A backend whose answers stay open until the test releases them, so messages can be typed while one streams. */
function controllableBackend(opts: { authFirstStream?: boolean; auth?: boolean } = {}) {
  const posts: string[] = [];
  const release: Array<() => void> = [];
  let streams = 0;
  const info: ProjectInfo = { ...project, auth: opts.auth ? { mode: "verified" } : undefined } as ProjectInfo;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/v1/projects/demo")) return new Response(JSON.stringify(info), { status: 200 });
    if (u.endsWith("/chat/stream")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      posts.push(body.message);
      const n = ++streams;
      if (opts.authFirstStream && n === 1) return new Response(JSON.stringify({ error: { code: "token_expired", message: "expired" } }), { status: 401 });
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(formatSSE({ event: "start", data: { conversationId: "c1", userMessageId: `u${n}`, messageId: `m${n}`, provider: "mock" } })));
            c.enqueue(enc.encode(formatSSE({ event: "token", data: { delta: `answer to ${body.message}` } })));
            release.push(() => {
              c.enqueue(enc.encode(formatSSE({ event: "done", data: { messageId: `m${n}`, finishReason: "stop" } })));
              c.close();
            });
          },
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, posts, finish: () => release.shift()?.() };
}

async function type(text: string) {
  fireEvent.change(screen.getByTestId("chatbot-input"), { target: { value: text } });
  await act(async () => {
    fireEvent.click(screen.getByTestId("chatbot-send"));
  });
}

describe("ChatPanel message queue", () => {
  it("queues messages typed while an answer streams and sends them one at a time, in order", async () => {
    const b = controllableBackend();
    render(<ChatPanel baseUrl="http://api.test" projectId="demo" userId="u" fetch={b.fetchImpl} />);
    await screen.findByText("Hello from the demo");

    await type("first");
    await waitFor(() => expect(b.posts).toEqual(["first"]));
    await type("second");
    await type("third");
    // still only one request in flight; the others wait visibly
    expect(b.posts).toEqual(["first"]);
    expect(screen.getAllByTestId("chatbot-queued-item").map((e) => e.textContent)).toEqual(["second×", "third×"]);
    expect(screen.getByTestId("chatbot-stop")).toBeTruthy();

    await act(async () => b.finish());
    await waitFor(() => expect(b.posts).toEqual(["first", "second"]));
    expect(screen.getAllByTestId("chatbot-queued-item")).toHaveLength(1);
    await act(async () => b.finish());
    await waitFor(() => expect(b.posts).toEqual(["first", "second", "third"]));
    await act(async () => b.finish());
    await waitFor(() => expect(screen.getAllByTestId("chatbot-turn-assistant").every((e) => e.getAttribute("data-status") === "complete")).toBe(true));
    expect(screen.queryByTestId("chatbot-queue")).toBeNull();
    expect(screen.getAllByTestId("chatbot-turn-user").map((e) => e.textContent)).toEqual(["first", "second", "third"]);
  });

  it("a removed queued message is never sent; New chat drops the queue", async () => {
    const b = controllableBackend();
    render(<ChatPanel baseUrl="http://api.test" projectId="demo" userId="u" fetch={b.fetchImpl} />);
    await screen.findByText("Hello from the demo");
    await type("first");
    await type("keep");
    await type("drop me");
    fireEvent.click(screen.getByLabelText("Remove drop me"));
    await act(async () => b.finish());
    await waitFor(() => expect(b.posts).toEqual(["first", "keep"]));
    await type("lost on new chat");
    fireEvent.click(screen.getByText("New chat"));
    await act(async () => b.finish());
    await new Promise((r) => setTimeout(r, 30));
    expect(b.posts).toEqual(["first", "keep"]);
  });

  it("after 401 the message returns to the input, the queue pauses, nothing is re-sent until Reconnect", async () => {
    const b = controllableBackend({ authFirstStream: true });
    let tokenCalls = 0;
    render(<ChatPanel baseUrl="http://api.test" projectId="demo" fetch={b.fetchImpl} getToken={() => (tokenCalls++, "tok")} />);
    await screen.findByText("Hello from the demo");
    await type("needs auth");
    expect(await screen.findByTestId("chatbot-auth-required")).toBeTruthy();
    expect((screen.getByTestId("chatbot-input") as HTMLTextAreaElement).value).toBe("needs auth");
    expect(b.posts).toEqual(["needs auth"]);
    await new Promise((r) => setTimeout(r, 30));
    expect(b.posts).toEqual(["needs auth"]); // no automatic repeat

    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-reconnect"));
    });
    await waitFor(() => expect(screen.queryByTestId("chatbot-auth-required")).toBeNull());
    expect(tokenCalls).toBeGreaterThan(0);
    expect(b.posts).toEqual(["needs auth"]); // reconnect itself sends nothing
    await type("needs auth");
    await waitFor(() => expect(b.posts).toEqual(["needs auth", "needs auth"])); // only because the user pressed Send
  });
});
