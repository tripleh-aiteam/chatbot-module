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
