import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { FileCard, formatFileSize } from "./FileCard.js";

describe("FileCard", () => {
  it("formats file sizes correctly", () => {
    expect(formatFileSize(500)).toBe("500 B");
    expect(formatFileSize(1024)).toBe("1.0 KB");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(1048576)).toBe("1.0 MB");
    expect(formatFileSize(2621440)).toBe("2.5 MB");
  });

  it("renders a direct download anchor link when onActivate is not provided", () => {
    const html = renderToStaticMarkup(
      <FileCard
        name="data.zip"
        size={2048}
        href="/api/v1/media/data.zip"
        download="data.zip"
      />,
    );
    expect(html).toContain('<a class="file-card"');
    expect(html).toContain('href="/api/v1/media/data.zip"');
    expect(html).toContain('download="data.zip"');
    expect(html).toContain("data.zip");
    expect(html).toContain("2.0 KB");
    expect(html).toContain("下载");
  });

  it("renders a previewable card with '查看' and an inline download button when onActivate is provided", () => {
    const html = renderToStaticMarkup(
      <FileCard
        name="notes.md"
        size={1024}
        href="/api/v1/media/notes.md"
        download="notes.md"
        onActivate={vi.fn()}
      />,
    );
    expect(html).toContain('class="file-card file-card--previewable"');
    expect(html).toContain('role="button"');
    expect(html).toContain("notes.md");
    expect(html).toContain("1.0 KB");
    expect(html).toContain("查看");
    // Contains separate download link
    expect(html).toContain('<a href="/api/v1/media/notes.md" download="notes.md" class="file-card-download"');
  });

  it("renders an expandable card without download link or trailing download icon when href is omitted", () => {
    const html = renderToStaticMarkup(
      <FileCard
        name="diff.patch"
        size={512}
        onActivate={vi.fn()}
      />,
    );
    expect(html).toContain('role="button"');
    expect(html).toContain("diff.patch");
    expect(html).toContain("查看");
    expect(html).not.toContain('href=');
    expect(html).not.toContain("file-card-download");
  });
});
