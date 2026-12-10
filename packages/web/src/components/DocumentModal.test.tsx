import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Attachment } from "@pibot/protocol";
import { DocumentModal } from "./DocumentModal.js";

describe("DocumentModal", () => {
  it("does not render when open is false", () => {
    const attachment: Attachment = {
      kind: "file",
      url: "/api/v1/media/doc.md",
      name: "doc.md",
      size: 1024,
    };
    const html = renderToStaticMarkup(
      <DocumentModal open={false} attachment={attachment} onClose={vi.fn()} />,
    );
    expect(html).toBe("");
  });

  it("does not render when attachment is null", () => {
    const html = renderToStaticMarkup(
      <DocumentModal open={true} attachment={null} onClose={vi.fn()} />,
    );
    expect(html).toBe("");
  });

  it("renders modal structure with header, title, badge, download button and loading spinner for markdown", () => {
    const attachment: Attachment = {
      kind: "file",
      url: "/api/v1/media/guide.md",
      name: "guide.md",
      size: 1536,
    };

    const html = renderToStaticMarkup(
      <DocumentModal open={true} attachment={attachment} onClose={vi.fn()} />,
    );

    expect(html).toContain("document-modal");
    expect(html).toContain("file-viewer-head");
    expect(html).toContain("guide.md");
    expect(html).toContain("Markdown · 1.5 KB");
    expect(html).toContain('href="/api/v1/media/guide.md"');
    expect(html).toContain('download="guide.md"');
    expect(html).toContain("正在加载文档…");
    expect(html).toContain("关闭预览");
    expect(html).not.toContain("新标签页打开");
  });

  it("renders badge and download button for code files", () => {
    const attachment: Attachment = {
      kind: "file",
      url: "/api/v1/media/script.ts",
      name: "script.ts",
      size: 2048,
    };

    const html = renderToStaticMarkup(
      <DocumentModal open={true} attachment={attachment} onClose={vi.fn()} />,
    );

    expect(html).toContain("script.ts");
    expect(html).toContain("TypeScript");
    expect(html).toContain("2.0 KB");
    expect(html).toContain('href="/api/v1/media/script.ts"');
  });

  it("renders badge and download button for PDF documents", () => {
    const attachment: Attachment = {
      kind: "file",
      url: "/api/v1/media/report.pdf",
      name: "report.pdf",
      size: 50000,
    };

    const html = renderToStaticMarkup(
      <DocumentModal open={true} attachment={attachment} onClose={vi.fn()} />,
    );

    expect(html).toContain("report.pdf");
    expect(html).toContain("PDF · 48.8 KB");
    expect(html).toContain('href="/api/v1/media/report.pdf"');
    expect(html).not.toContain("新标签页打开");
  });

  it("renders unsupported fallback for binary files", () => {
    const attachment: Attachment = {
      kind: "file",
      url: "/api/v1/media/data.zip",
      name: "data.zip",
      size: 1048576,
    };

    const html = renderToStaticMarkup(
      <DocumentModal open={true} attachment={attachment} onClose={vi.fn()} />,
    );

    expect(html).toContain("data.zip");
    expect(html).toContain("document-modal-unsupported");
    expect(html).toContain("此文件格式暂不支持在线预览，请下载后查看。");
    expect(html).toContain('href="/api/v1/media/data.zip"');
    expect(html).toContain("下载文件");
  });
});
