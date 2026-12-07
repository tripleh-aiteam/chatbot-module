import { describe, expect, it } from "vitest";
import { SSEParser, detectLanguage, formatSSE, sanitizeAction } from "../src/protocol/index";

describe("SSEParser", () => {
  it("reassembles events split at arbitrary byte boundaries, CRLF and multi-line data", () => {
    const events: [string, string][] = [];
    const p = new SSEParser((e, d) => events.push([e, d]));
    const wire = ': comment\r\nevent: token\r\ndata: {"delta":"he"}\r\n\r\nevent: token\ndata: line1\ndata: line2\n\n' + formatSSE({ event: "done", data: { messageId: "m", finishReason: "stop" } });
    for (const ch of wire) p.push(ch); // worst case: one character at a time
    p.end();
    expect(events).toEqual([
      ["token", '{"delta":"he"}'],
      ["token", "line1\nline2"],
      ["done", '{"messageId":"m","finishReason":"stop"}'],
    ]);
  });

  it("flushes a final event without a trailing blank line", () => {
    const events: string[] = [];
    const p = new SSEParser((_e, d) => events.push(d));
    p.push("data: last");
    p.end();
    expect(events).toEqual(["last"]);
  });
});

describe("sanitizeAction", () => {
  it("never accepts the removed 1.x script action", () => {
    expect(sanitizeAction({ type: "script", code: "alert(1)" })).toBeNull();
  });

  it("accepts internal paths and http(s) external URLs only", () => {
    expect(sanitizeAction({ type: "navigate", to: "/reports" })).toEqual({ type: "navigate", to: "/reports", label: undefined });
    expect(sanitizeAction({ type: "navigate", to: "javascript:alert(1)" })).toBeNull();
    expect(sanitizeAction({ type: "navigate", to: "//evil.example" })).toBeNull();
    expect(sanitizeAction({ type: "navigate", to: "javascript:alert(1)", external: true })).toBeNull();
    expect(sanitizeAction({ type: "navigate", to: "https://example.com/x", external: true })).toMatchObject({ external: true });
  });

  it("accepts ui commands with safe names and caps suggested replies", () => {
    expect(sanitizeAction({ type: "ui_command", command: "scroll_top" })).toMatchObject({ command: "scroll_top" });
    expect(sanitizeAction({ type: "ui_command", command: "x; alert(1)" })).toBeNull();
    const many = sanitizeAction({ type: "suggest_replies", replies: ["a", "b", "c", "d", "e", "f", "g", 3] });
    expect(many).toEqual({ type: "suggest_replies", replies: ["a", "b", "c", "d", "e", "f"] });
    expect(sanitizeAction({ type: "unknown" })).toBeNull();
    expect(sanitizeAction(null)).toBeNull();
  });
});

describe("detectLanguage", () => {
  it("detects Korean by Hangul share", () => {
    expect(detectLanguage("회의 결정 사항을 알려줘")).toBe("ko");
    expect(detectLanguage("What was decided?")).toBe("en");
    expect(detectLanguage("")).toBe("en");
  });
});
