/** How attachment chips describe a file's reading (2.6), in English and Korean. */
import { describe, expect, it } from "vitest";
import { TEXT } from "../src/react/strings";

describe("fileReading text", () => {
  it("English", () => {
    const t = TEXT.en.fileReading;
    expect(t({ status: "read", format: "pdf", pages: 12 })).toBe("12 pages read");
    expect(t({ status: "read", format: "pptx", pages: 3 })).toBe("3 slides read");
    expect(t({ status: "read", format: "pdf", pages: 400, pagesRead: 300, truncated: true })).toBe("first 300 of 400 pages used");
    expect(t({ status: "read", format: "text", truncated: true })).toBe("only the first part is used");
    expect(t({ status: "read", format: "docx" })).toBe("read");
    expect(t({ status: "not_read", reason: "ocr_not_configured" })).toBe("image not read: no text recognition is set up");
    expect(t({ status: "failed", reason: "encrypted" })).toBe("not read: password-protected");
    expect(t({ status: "failed", reason: "something-new" })).toBe("not read");
  });

  it("Korean has the same cases", () => {
    const t = TEXT.ko.fileReading;
    expect(t({ status: "read", format: "pdf", pages: 12 })).toBe("12쪽 읽음");
    expect(t({ status: "read", format: "pdf", pages: 400, pagesRead: 300, truncated: true })).toBe("400쪽 중 앞 300쪽만 사용");
    expect(t({ status: "not_read", reason: "no_text" })).toBe("텍스트 없음(스캔본이거나 빈 파일?)");
    expect(t({ status: "failed", reason: "corrupt" })).toBe("읽지 못함: 손상된 파일");
  });
});
