import { describe, expect, it } from "vitest";
import { classifyReply, SILENT_MARKER } from "./silence.js";

describe("SILENT_MARKER", () => {
  it("is the NO_REPLY token", () => {
    expect(SILENT_MARKER).toBe("NO_REPLY");
  });
});

describe("classifyReply: interactive lane", () => {
  it("silences an exact NO_REPLY", () => {
    expect(classifyReply("NO_REPLY", "interactive")).toBe("silent");
  });

  it("matches the marker case-insensitively", () => {
    expect(classifyReply("no_reply", "interactive")).toBe("silent");
    expect(classifyReply("No_Reply", "interactive")).toBe("silent");
  });

  it("ignores surrounding whitespace", () => {
    expect(classifyReply("  \n\t NO_REPLY \r\n ", "interactive")).toBe("silent");
  });

  it("accepts the spaced NO REPLY form", () => {
    expect(classifyReply("NO REPLY", "interactive")).toBe("silent");
    expect(classifyReply("no reply", "interactive")).toBe("silent");
  });

  it("returns empty for a blank reply", () => {
    expect(classifyReply("", "interactive")).toBe("empty");
  });

  it("returns empty for a whitespace-only reply", () => {
    expect(classifyReply("  \n\t\r\n ", "interactive")).toBe("empty");
  });

  it("delivers when the marker is mentioned inside a Chinese sentence", () => {
    expect(classifyReply("我不会回复 NO_REPLY 这个词", "interactive")).toBe(
      "deliver",
    );
  });

  it("silences the marker with a full stop, markdown or quotes around it (nothing to show anyway)", () => {
    for (const text of ["NO_REPLY.", "NO_REPLY。", "NO_REPLY！", "`NO_REPLY`", "**NO_REPLY**", "“NO_REPLY”"]) {
      expect(classifyReply(text, "interactive")).toBe("silent");
    }
  });

  it("delivers when the marker is followed by text", () => {
    expect(classifyReply("NO_REPLY 因为没什么可说", "interactive")).toBe(
      "deliver",
    );
  });

  it("delivers when only one line of a multi-line reply is the marker", () => {
    expect(classifyReply("好的\nNO_REPLY", "interactive")).toBe("deliver");
  });

  it("delivers the [SILENT] token in the interactive lane", () => {
    expect(classifyReply("[SILENT]", "interactive")).toBe("deliver");
  });

  it("rejects non-marker separators", () => {
    expect(classifyReply("NO-REPLY", "interactive")).toBe("deliver");
    expect(classifyReply("NOREPLY", "interactive")).toBe("deliver");
  });

  it("delivers a normal Chinese reply", () => {
    expect(classifyReply("已完成，结果如下。", "interactive")).toBe("deliver");
  });
});

describe("classifyReply: autonomous lane", () => {
  it("silences an exact NO_REPLY", () => {
    expect(classifyReply("NO_REPLY", "autonomous")).toBe("silent");
  });

  it("matches the marker case-insensitively", () => {
    expect(classifyReply("no_reply", "autonomous")).toBe("silent");
    expect(classifyReply("No_Reply", "autonomous")).toBe("silent");
  });

  it("accepts the spaced NO REPLY form", () => {
    expect(classifyReply("NO REPLY", "autonomous")).toBe("silent");
    expect(classifyReply("no reply", "autonomous")).toBe("silent");
  });

  it("ignores surrounding whitespace", () => {
    expect(classifyReply("\n  NO_REPLY \n", "autonomous")).toBe("silent");
  });

  it("silences when the first line is the marker", () => {
    expect(classifyReply("NO_REPLY\n今天没有新任务", "autonomous")).toBe(
      "silent",
    );
  });

  it("silences when the indented first line is the marker", () => {
    expect(classifyReply("  no_reply  \n今天没有新任务", "autonomous")).toBe(
      "silent",
    );
  });

  it("silences when the last line is the marker", () => {
    expect(classifyReply("今天没有新任务\nNO_REPLY", "autonomous")).toBe(
      "silent",
    );
  });

  it("handles CRLF line endings", () => {
    expect(classifyReply("今日无更新\r\nno reply", "autonomous")).toBe("silent");
  });

  it("silences a reply that starts with [SILENT]", () => {
    expect(classifyReply("[SILENT] 今天没有新任务", "autonomous")).toBe(
      "silent",
    );
  });

  it("matches the [SILENT] prefix case-insensitively", () => {
    expect(classifyReply("[silent] nothing new", "autonomous")).toBe("silent");
    expect(classifyReply("[Silent] 没有新情况", "autonomous")).toBe("silent");
  });

  it("delivers a normal report", () => {
    expect(classifyReply("任务完成：3 个文件已更新。", "autonomous")).toBe(
      "deliver",
    );
  });

  it("delivers when the marker appears mid-sentence", () => {
    expect(classifyReply("报告里我提到了 NO_REPLY 这个词", "autonomous")).toBe(
      "deliver",
    );
  });

  it("delivers when the marker is a middle line", () => {
    expect(classifyReply("汇报\nNO_REPLY\n更多内容", "autonomous")).toBe(
      "deliver",
    );
  });

  it("silences the marker with trailing punctuation", () => {
    expect(classifyReply("NO_REPLY.", "autonomous")).toBe("silent");
    expect(classifyReply("NO_REPLY。", "autonomous")).toBe("silent");
  });

  it("delivers when [SILENT] appears but not at the start", () => {
    expect(
      classifyReply("今日汇报：一切正常。\n[SILENT] 由我处理", "autonomous"),
    ).toBe("deliver");
  });

  it("delivers when [SILENT] is only the last line", () => {
    expect(classifyReply("今日汇报：一切正常。\n[SILENT]", "autonomous")).toBe(
      "deliver",
    );
  });

  it("delivers a Chinese report quoting the marker", () => {
    expect(
      classifyReply("今天没有新任务。\n我会在需要时输出 NO_REPLY。", "autonomous"),
    ).toBe("deliver");
  });

  it("returns empty for a blank reply", () => {
    expect(classifyReply("", "autonomous")).toBe("empty");
  });

  it("returns empty for a whitespace-only reply", () => {
    expect(classifyReply("\n \t\r\n", "autonomous")).toBe("empty");
  });
});
