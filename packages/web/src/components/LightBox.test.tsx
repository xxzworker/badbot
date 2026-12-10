import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Attachment } from "@pibot/protocol";
import { LightBox } from "./LightBox.js";

describe("LightBox", () => {
  it("returns null when url is null", () => {
    const html = renderToStaticMarkup(
      <LightBox url={null} onClose={vi.fn()} />,
    );
    expect(html).toBe("");
  });

  it("renders a single image without nav buttons or counter", () => {
    const html = renderToStaticMarkup(
      <LightBox url="https://example.com/single.png" onClose={vi.fn()} />,
    );
    expect(html).toContain('src="https://example.com/single.png"');
    expect(html).toContain("lightbox-overlay");
    expect(html).toContain("lightbox-close");
    expect(html).not.toContain("lightbox-nav");
    expect(html).not.toContain("lightbox-counter");
  });

  it("renders multiple images with navigation buttons and counter", () => {
    const urls = [
      "https://example.com/img1.png",
      "https://example.com/img2.png",
      "https://example.com/img3.png",
    ];
    const html = renderToStaticMarkup(
      <LightBox
        url="https://example.com/img2.png"
        urls={urls}
        onClose={vi.fn()}
      />,
    );
    expect(html).toContain('src="https://example.com/img2.png"');
    expect(html).toContain("lightbox-nav-prev");
    expect(html).toContain("lightbox-nav-next");
    expect(html).toContain("lightbox-counter");
    expect(html).toContain("2 / 3");
  });

  it("offers the original download and reference action for a chat attachment", () => {
    const attachment: Attachment = { kind: "image", url: "/media/character.png", name: "character.png" };
    const html = renderToStaticMarkup(
      <LightBox
        url={attachment.url}
        attachments={[attachment]}
        onClose={vi.fn()}
        onUseAsReference={vi.fn()}
      />,
    );
    expect(html).toContain('href="/media/character.png"');
    expect(html).toContain('download="character.png"');
    expect(html).toContain("下载原图");
    expect(html).toContain("用作参考");
  });

  it("does not offer reference mode without a composer callback", () => {
    const html = renderToStaticMarkup(
      <LightBox url="/media/library.png" onClose={vi.fn()} />,
    );
    expect(html).toContain("下载原图");
    expect(html).not.toContain("用作参考");
  });
});
