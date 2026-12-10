import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Attachment } from "@pibot/protocol";
import { MessageAttachments } from "./MessageAttachments.js";

function image(name: string): Attachment {
  return { kind: "image", url: `/files/${name}.png`, name } as Attachment;
}

function render(attachments: Attachment[]): string {
  return renderToStaticMarkup(
    <MessageAttachments attachments={attachments} onOpenLightbox={() => undefined} />,
  );
}

describe("MessageAttachments", () => {
  it("shows one image as a plain thumbnail without stack or count row", () => {
    const html = render([image("a")]);
    expect(html).toContain("message-attachment-thumb");
    expect(html).not.toContain("message-attachments-stack");
    expect(html).not.toContain("张图片");
  });

  it("stacks 2 to 4 images with a count and renders up to 4 layers", () => {
    const html = render([image("a"), image("b"), image("c"), image("d")]);
    expect(html).toContain("message-attachments-stack");
    expect(html).toContain("4 张图片");
    expect(html).toContain('aria-label="查看 4 张图片"');
    expect(html).toContain("message-attachments-count-row");
    // All 4 cards are rendered as layers
    expect(html.match(/<img /g)?.length).toBe(4);
    // No +N badge because count does not exceed 4
    expect(html).not.toContain("message-attachments-stack-badge");
  });

  it("stacks more than 4 images: renders 4 layers and shows a +N badge for remaining", () => {
    const html = render([
      image("a"),
      image("b"),
      image("c"),
      image("d"),
      image("e"),
      image("f"),
    ]);
    expect(html).toContain("message-attachments-stack");
    expect(html).toContain("6 张图片");
    expect(html).toContain("message-attachments-stack-badge");
    expect(html).toContain("+2");
    // Only 4 image layers are rendered
    expect(html.match(/<img /g)?.length).toBe(4);
  });

  it("renders a previewable card for markdown files when onOpenDocument is provided", () => {
    const mdAttachment: Attachment = {
      kind: "file",
      url: "/api/v1/media/doc.md",
      name: "doc.md",
      size: 2048,
    };
    const html = renderToStaticMarkup(
      <MessageAttachments
        attachments={[mdAttachment]}
        onOpenLightbox={() => undefined}
        onOpenDocument={() => undefined}
      />,
    );
    expect(html).toContain("file-card--previewable");
    expect(html).toContain("doc.md");
    expect(html).toContain("2.0 KB");
    expect(html).toContain("查看");
    expect(html).toContain('href="/api/v1/media/doc.md"');
    expect(html).toContain('download="doc.md"');
  });

  it("renders a previewable card for PDF files when onOpenDocument is provided", () => {
    const pdfAttachment: Attachment = {
      kind: "file",
      url: "/api/v1/media/paper.pdf",
      name: "paper.pdf",
      size: 10240,
    };
    const html = renderToStaticMarkup(
      <MessageAttachments
        attachments={[pdfAttachment]}
        onOpenLightbox={() => undefined}
        onOpenDocument={() => undefined}
      />,
    );
    expect(html).toContain("file-card--previewable");
    expect(html).toContain("paper.pdf");
    expect(html).toContain("10.0 KB");
    expect(html).toContain("查看");
  });

  it("renders a direct download card for unsupported files even when onOpenDocument is provided", () => {
    const zipAttachment: Attachment = {
      kind: "file",
      url: "/api/v1/media/data.zip",
      name: "data.zip",
      size: 51200,
    };
    const html = renderToStaticMarkup(
      <MessageAttachments
        attachments={[zipAttachment]}
        onOpenLightbox={() => undefined}
        onOpenDocument={() => undefined}
      />,
    );
    expect(html).not.toContain("file-card--previewable");
    expect(html).toContain('<a class="file-card message-attachment-file"');
    expect(html).toContain('href="/api/v1/media/data.zip"');
    expect(html).toContain('download="data.zip"');
    expect(html).toContain('aria-label="下载 data.zip"');
    expect(html).toContain("下载");
  });
});
