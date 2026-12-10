// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryItem } from "@pibot/protocol";

const { apiMock } = vi.hoisted(() => ({ apiMock: { getLibrary: vi.fn() } }));
vi.mock("../../api/index.js", () => ({ api: apiMock }));

import {
  BotLibraryContent,
  MAX_BULK_PACK,
  libraryZipName,
  matchesLibraryFilter,
  matchesLibraryQuery,
  packLibraryImages,
} from "./BotLibraryPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (kind: LibraryItem["kind"], overrides: Partial<LibraryItem> = {}): LibraryItem => ({
  kind,
  url: `/media/${kind}`,
  messageId: "message-1",
  role: "assistant",
  createdAt: Date.now(),
  ...overrides,
});

describe("BotLibraryPage image filter", () => {
  it("keeps only image items for the 图片 filter", () => {
    expect(matchesLibraryFilter(item("image"), "images")).toBe(true);
    expect(matchesLibraryFilter(item("video"), "images")).toBe(false);
    expect(matchesLibraryFilter(item("file"), "images")).toBe(false);
    expect(matchesLibraryFilter(item("link"), "images")).toBe(false);
  });
});

describe("BotLibraryPage search", () => {
  it("finds a picture by its name or by what it was asked to show, every word in any case", () => {
    const named: LibraryItem = { ...item("image"), name: "林夏-春装-1.png" };
    const prompted: LibraryItem = { ...item("image"), prompt: "Lin Xia spring outfit, 9:16" };
    expect(matchesLibraryQuery(named, "林夏")).toBe(true);
    expect(matchesLibraryQuery(named, "林夏 春装")).toBe(true);
    expect(matchesLibraryQuery(named, "林夏 冬装")).toBe(false);
    expect(matchesLibraryQuery(prompted, "SPRING")).toBe(true);
    expect(matchesLibraryQuery(prompted, "")).toBe(true);
  });
});

describe("libraryZipName", () => {
  it("uses the shared prefix for a named set and falls back to 图片 otherwise", () => {
    expect(
      libraryZipName([
        item("image", { url: "/media/a1.png", name: "林夏-春装-1.png" }),
        item("image", { url: "/media/a2.png", name: "林夏-春装-2.png" }),
      ]),
    ).toBe("林夏-春装.zip");
    expect(libraryZipName([item("image", { url: "/media/rand-id.png" })])).toBe("图片.zip");
    expect(
      libraryZipName([
        item("image", { url: "/media/a1.png", name: "林夏-春装-1.png" }),
        item("image", { url: "/media/b1.png", name: "咖啡-1.png" }),
      ]),
    ).toBe("图片.zip");
  });
});

describe("packLibraryImages", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("caps concurrent fetch calls and rejects above MAX_BULK_PACK", async () => {
    let active = 0;
    let peak = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }),
    );

    const pictures = Array.from({ length: 6 }, (_, i) =>
      item("image", { url: `/media/p-${String(i)}.png`, messageId: `m-${String(i)}`, name: `林夏-春装-${String(i + 1)}.png` }),
    );
    const result = await packLibraryImages(pictures, { concurrency: 2 });
    expect(peak).toBeLessThanOrEqual(2);
    expect(result.filename).toBe("林夏-春装.zip");
    expect(result.blob.type).toBe("application/zip");

    const tooMany = Array.from({ length: MAX_BULK_PACK + 1 }, (_, i) =>
      item("image", { url: `/media/x-${String(i)}.png`, messageId: `m-${String(i)}` }),
    );
    await expect(packLibraryImages(tooMany)).rejects.toThrow();
  });
});

describe("BotLibraryContent multi-select and bulk download", () => {
  let container: HTMLDivElement;
  let root: Root;

  const findButton = (text: string): HTMLButtonElement | undefined =>
    [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("toggles selection, packs only selected images, and clears on exit", async () => {
    const pictures = [
      item("image", { url: "/media/1.png", messageId: "m1", name: "林夏-春装-1.png" }),
      item("image", { url: "/media/2.png", messageId: "m2", name: "林夏-春装-2.png" }),
      item("image", { url: "/media/3.png", messageId: "m3", name: "林夏-春装-3.png" }),
    ];
    apiMock.getLibrary.mockResolvedValue({ items: pictures });

    const fetched: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetched.push(url);
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
      }),
    );

    let downloadedName = "";
    let downloadedBlob: Blob | null = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      downloadedBlob = blob instanceof Blob ? blob : null;
      return "blob:test-zip";
    });
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
    });

    try {
      await act(async () => root.render(<BotLibraryContent botId="bot-1" />));
      await act(async () => findButton("图片")?.click());

      // Enter selection mode
      await act(async () => findButton("选择")?.click());
      const downloadBtnEmpty = container.querySelector<HTMLButtonElement>(".library-bulk-download");
      expect(downloadBtnEmpty?.disabled).toBe(true);

      // Select tile 0 and tile 2, toggle tile 1 on then off
      const tiles = () => [...container.querySelectorAll<HTMLButtonElement>(".library-image-tile")];
      await act(async () => tiles()[0]?.click());
      await act(async () => tiles()[1]?.click());
      await act(async () => tiles()[1]?.click());
      await act(async () => tiles()[2]?.click());

      expect(container.querySelector(".library-bulk-count")?.textContent).toBe("已选 2 张");
      const downloadBtn = container.querySelector<HTMLButtonElement>(".library-bulk-download");
      expect(downloadBtn?.disabled).toBe(false);
      expect(downloadBtn?.textContent).toContain("下载（2）");

      // Pack and download only the 2 selected items
      await act(async () => {
        downloadBtn?.click();
      });
      expect(fetched).toEqual(["/media/1.png", "/media/3.png"]);
      expect(downloadedName).toBe("林夏-春装.zip");
      expect(downloadedBlob).not.toBeNull();
      const zipText = new TextDecoder().decode(await downloadedBlob!.arrayBuffer());
      expect(zipText).toContain("林夏-春装-1.png");
      expect(zipText).toContain("林夏-春装-3.png");
      expect(zipText).not.toContain("林夏-春装-2.png");
      expect(clickSpy).toHaveBeenCalledTimes(1);

      // Select all then clear all via 取消
      await act(async () => findButton("全选")?.click());
      expect(container.querySelector(".library-bulk-count")?.textContent).toBe("已选 3 张");
      await act(async () => findButton("取消")?.click());
      expect(container.querySelector(".library-bulk-bar")).toBeNull();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("clears selection when switching filter tab or changing search query", async () => {
    const pictures = Array.from({ length: 13 }, (_, i) =>
      item("image", { url: `/media/img-${String(i)}.png`, messageId: `m-${String(i)}`, name: `图-${String(i)}.png` }),
    );
    apiMock.getLibrary.mockResolvedValue({ items: pictures });

    await act(async () => root.render(<BotLibraryContent botId="bot-1" />));
    await act(async () => findButton("图片")?.click());
    await act(async () => findButton("选择")?.click());
    await act(async () => container.querySelector<HTMLButtonElement>(".library-image-tile")?.click());
    expect(container.querySelector(".library-bulk-count")?.textContent).toBe("已选 1 张");

    // Switching filter tab clears selection and exits selection mode
    await act(async () => findButton("全部")?.click());
    expect(container.querySelector(".library-bulk-bar")).toBeNull();

    // Switching back to 图片 does not resurrect previous selection
    await act(async () => findButton("图片")?.click());
    await act(async () => findButton("选择")?.click());
    expect(container.querySelector(".library-bulk-count")?.textContent).toBe("已选 0 张");

    // Changing search query clears selection
    await act(async () => container.querySelector<HTMLButtonElement>(".library-image-tile")?.click());
    expect(container.querySelector(".library-bulk-count")?.textContent).toBe("已选 1 张");
    const search = container.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(search, "图-2");
      search!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector(".library-bulk-bar")).toBeNull();
  });
});

describe("BotLibraryContent link copy", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("puts a copy button on link rows only and copies the url without opening it", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    apiMock.getLibrary.mockResolvedValue({
      items: [item("link", { url: "https://example.com/a" }), item("file", { messageId: "message-2" })],
    });
    await act(async () => root.render(<BotLibraryContent botId="bot-1" />));

    const copyButtons = container.querySelectorAll<HTMLButtonElement>(".library-row-copy");
    expect(copyButtons).toHaveLength(1);
    await act(async () => copyButtons[0]!.click());
    expect(writeText).toHaveBeenCalledWith("https://example.com/a");
    expect(openSpy).not.toHaveBeenCalled();
    expect(copyButtons[0]!.getAttribute("aria-label")).toBe("已复制");
  });
});
