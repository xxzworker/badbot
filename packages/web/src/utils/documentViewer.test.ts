import { describe, expect, it } from "vitest";
import {
  buildPdfPreviewUrl,
  canRenderInlinePdf,
  decodeDataUrl,
  getDocumentInfo,
  isPreviewableDocument,
  MAX_PREVIEW_LINES,
  truncateDocumentText,
} from "./documentViewer.js";

describe("documentViewer", () => {
  it("identifies Markdown documents", () => {
    expect(getDocumentInfo("README.md")).toEqual({ kind: "markdown", label: "Markdown" });
    expect(getDocumentInfo("notes.markdown")).toEqual({ kind: "markdown", label: "Markdown" });
    expect(getDocumentInfo("unknown-file", "text/markdown")).toEqual({ kind: "markdown", label: "Markdown" });
    expect(isPreviewableDocument("analysis.md")).toBe(true);
  });

  it("identifies PDF documents", () => {
    expect(getDocumentInfo("report.pdf")).toEqual({ kind: "pdf", label: "PDF" });
    expect(getDocumentInfo("doc", "application/pdf")).toEqual({ kind: "pdf", label: "PDF" });
    expect(isPreviewableDocument("report.pdf")).toBe(true);
  });

  it("identifies code and config files with languages", () => {
    expect(getDocumentInfo("server.ts")).toEqual({ kind: "code", language: "typescript", label: "TypeScript" });
    expect(getDocumentInfo("main.py")).toEqual({ kind: "code", language: "python", label: "Python" });
    expect(getDocumentInfo("config.json")).toEqual({ kind: "code", language: "json", label: "JSON" });
    expect(getDocumentInfo("compose.yml")).toEqual({ kind: "code", language: "yaml", label: "YAML" });
    expect(getDocumentInfo("query.sql")).toEqual({ kind: "code", language: "sql", label: "SQL" });
    expect(isPreviewableDocument("test.py")).toBe(true);
  });

  it("identifies plain text and logs", () => {
    expect(getDocumentInfo("output.txt")).toEqual({ kind: "text", label: "纯文本" });
    expect(getDocumentInfo("app.log")).toEqual({ kind: "text", label: "日志" });
    expect(getDocumentInfo("data.csv")).toEqual({ kind: "text", label: "CSV" });
    expect(getDocumentInfo("raw", "text/plain")).toEqual({ kind: "text", label: "纯文本" });
    expect(isPreviewableDocument("app.log")).toBe(true);
  });

  it("returns unsupported for binary files without inline preview", () => {
    expect(getDocumentInfo("archive.zip")).toEqual({ kind: "unsupported", label: "文件" });
    expect(getDocumentInfo("app.exe")).toEqual({ kind: "unsupported", label: "文件" });
    expect(getDocumentInfo("music.bin")).toEqual({ kind: "unsupported", label: "文件" });
    expect(isPreviewableDocument("archive.zip")).toBe(false);
  });

  it("truncates oversized text by line count and character limit", () => {
    const small = truncateDocumentText("a\nb\nc");
    expect(small).toEqual({
      text: "a\nb\nc",
      lines: ["a", "b", "c"],
      truncated: false,
      shownLines: 3,
    });

    const manyLines = Array.from({ length: MAX_PREVIEW_LINES + 50 }, (_, i) => `line ${i + 1}`).join("\n");
    const cappedLines = truncateDocumentText(manyLines);
    expect(cappedLines.truncated).toBe(true);
    expect(cappedLines.shownLines).toBe(MAX_PREVIEW_LINES);
    expect(cappedLines.lines).toHaveLength(MAX_PREVIEW_LINES);
    expect(cappedLines.lines[MAX_PREVIEW_LINES - 1]).toBe(`line ${MAX_PREVIEW_LINES}`);

    const longMultiLine = `${"x".repeat(60)}\n${"y".repeat(60)}\n${"z".repeat(60)}`;
    const cappedChars = truncateDocumentText(longMultiLine, 100, 130);
    expect(cappedChars.truncated).toBe(true);
    expect(cappedChars.lines).toEqual(["x".repeat(60), "y".repeat(60)]);
    expect(cappedChars.text).toBe(`${"x".repeat(60)}\n${"y".repeat(60)}`);

    const singleGiantLine = "a".repeat(200);
    const cappedSingle = truncateDocumentText(singleGiantLine, 100, 50);
    expect(cappedSingle.truncated).toBe(true);
    expect(cappedSingle.shownLines).toBe(1);
    expect(cappedSingle.text).toHaveLength(50);
  });

  it("appends native PDF viewer params to blob URLs", () => {
    expect(buildPdfPreviewUrl("blob:http://localhost/123")).toBe(
      "blob:http://localhost/123#toolbar=0&navpanes=0&view=FitH",
    );
  });

  it("detects when inline PDF rendering should fall back", () => {
    expect(canRenderInlinePdf({ userAgent: "Mozilla/5.0 Chrome/128.0", viewportWidth: 1280, pdfViewerEnabled: true })).toBe(true);
    expect(canRenderInlinePdf({ userAgent: "Mozilla/5.0 Electron/32.0", viewportWidth: 1024, pdfViewerEnabled: undefined })).toBe(true);
    expect(canRenderInlinePdf({ userAgent: "Mozilla/5.0 Chrome/128.0", viewportWidth: 390, pdfViewerEnabled: true })).toBe(false);
    expect(canRenderInlinePdf({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", viewportWidth: 1024 })).toBe(false);
    expect(canRenderInlinePdf({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5, viewportWidth: 1024 })).toBe(false);
    expect(canRenderInlinePdf({ userAgent: "Mozilla/5.0 (Linux; Android 14)", viewportWidth: 1024 })).toBe(false);
    expect(canRenderInlinePdf({ userAgent: "Mozilla/5.0 Electron/32.0", viewportWidth: 1280, pdfViewerEnabled: false })).toBe(false);
  });

  it("decodes base64 and utf-8 data URLs", () => {
    const utf8 = decodeDataUrl("data:text/markdown;charset=utf-8,%23%20Hello");
    expect(utf8?.mimeType).toBe("text/markdown");
    expect(new TextDecoder().decode(utf8?.bytes)).toBe("# Hello");

    const b64 = decodeDataUrl(`data:application/pdf;base64,${btoa("%PDF-1.4")}`);
    expect(b64?.mimeType).toBe("application/pdf");
    expect(new TextDecoder().decode(b64?.bytes)).toBe("%PDF-1.4");

    expect(decodeDataUrl("/api/v1/media/a.md")).toBeNull();
  });
});
