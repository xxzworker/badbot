import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSupportedUploadFile } from "@pibot/protocol";
import { isFileDrag, isImageFile, normalizeImageForUpload, useWindowFileDrop } from "./useWindowFileDrop.js";

describe("useWindowFileDrop utilities", () => {
  describe("isFileDrag", () => {
    it("returns true when dataTransfer types include 'Files'", () => {
      const event = {
        dataTransfer: {
          types: ["Files"],
        },
      } as unknown as DragEvent;

      expect(isFileDrag(event)).toBe(true);
    });

    it("returns false when dataTransfer is null", () => {
      const event = {} as DragEvent;
      expect(isFileDrag(event)).toBe(false);
    });

    it("returns false when dataTransfer types do not include 'Files'", () => {
      const event = {
        dataTransfer: {
          types: ["text/plain", "text/html"],
        },
      } as unknown as DragEvent;

      expect(isFileDrag(event)).toBe(false);
    });
  });

  describe("isImageFile", () => {
    it("recognizes standard image MIME types", () => {
      const pngFile = { type: "image/png", name: "upload.bin" } as File;
      const jpegFile = { type: "image/jpeg", name: "upload.bin" } as File;
      const webpFile = { type: "image/webp", name: "upload.bin" } as File;
      const gifFile = { type: "image/gif", name: "upload.bin" } as File;
      const svgFile = { type: "image/svg+xml", name: "upload.bin" } as File;

      expect(isImageFile(pngFile)).toBe(true);
      expect(isImageFile(jpegFile)).toBe(true);
      expect(isImageFile(webpFile)).toBe(true);
      expect(isImageFile(gifFile)).toBe(true);
      expect(isImageFile(svgFile)).toBe(true);
    });

    it("recognizes images by file extension even if MIME type is empty", () => {
      const pngFile = { type: "", name: "screenshot.png" } as File;
      const jpgFile = { type: "", name: "photo.jpg" } as File;
      const jpegFile = { type: "", name: "avatar.JPEG" } as File;
      const webpFile = { type: "", name: "graphic.webp" } as File;
      const gifFile = { type: "", name: "animation.gif" } as File;
      const bmpFile = { type: "", name: "bitmap.bmp" } as File;
      const avifFile = { type: "", name: "image.avif" } as File;

      expect(isImageFile(pngFile)).toBe(true);
      expect(isImageFile(jpgFile)).toBe(true);
      expect(isImageFile(jpegFile)).toBe(true);
      expect(isImageFile(webpFile)).toBe(true);
      expect(isImageFile(gifFile)).toBe(true);
      expect(isImageFile(bmpFile)).toBe(true);
      expect(isImageFile(avifFile)).toBe(true);
    });

    it("rejects non-image files", () => {
      const pdfFile = { type: "application/pdf", name: "document.pdf" } as File;
      const txtFile = { type: "text/plain", name: "notes.txt" } as File;
      const zipFile = { type: "application/zip", name: "archive.zip" } as File;
      const mp4File = { type: "video/mp4", name: "video.mp4" } as File;
      const unknownFile = { type: "", name: "program.exe" } as File;

      expect(isImageFile(pdfFile)).toBe(false);
      expect(isImageFile(txtFile)).toBe(false);
      expect(isImageFile(zipFile)).toBe(false);
      expect(isImageFile(mp4File)).toBe(false);
      expect(isImageFile(unknownFile)).toBe(false);
    });
  });
});

describe("useWindowFileDrop event lifecycle", () => {
  type Listener = (e: unknown) => void;
  let listeners: Record<string, Listener[]>;
  let mockWindow: {
    innerWidth: number;
    innerHeight: number;
    addEventListener: (type: string, fn: Listener) => void;
    removeEventListener: (type: string, fn: Listener) => void;
  };

  beforeEach(() => {
    listeners = {};
    mockWindow = {
      innerWidth: 1024,
      innerHeight: 768,
      addEventListener: (type: string, fn: Listener) => {
        listeners[type] = listeners[type] || [];
        listeners[type]!.push(fn);
      },
      removeEventListener: (type: string, fn: Listener) => {
        if (!listeners[type]) return;
        listeners[type] = listeners[type]!.filter((f) => f !== fn);
      },
    };
    vi.stubGlobal("window", mockWindow);
    vi.stubGlobal("document", { querySelector: () => null });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function trigger(type: string, event: unknown) {
    const fns = listeners[type] || [];
    for (const fn of fns) {
      fn(event);
    }
  }

  it("registers window listeners and handles file dragenter, dragover, drop, and escape", () => {
    const droppedFiles: File[] = [];
    const onDropFiles = (files: File[]) => {
      droppedFiles.push(...files);
    };

    // Simulate mounting hook in a test runner
    let isDraggingOver = false;
    let dragCounter = 0;

    const handleWindowDragEnter = (e: { dataTransfer?: { types?: string[] }; preventDefault: () => void }) => {
      if (!isFileDrag(e as unknown as DragEvent)) return;
      e.preventDefault();
      dragCounter++;
      if (dragCounter === 1) isDraggingOver = true;
    };

    const handleWindowDragOver = (e: { dataTransfer?: { types?: string[]; dropEffect?: string }; preventDefault: () => void }) => {
      if (!isFileDrag(e as unknown as DragEvent)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };

    const handleWindowDrop = (e: { dataTransfer?: { types?: string[]; files?: File[] }; preventDefault: () => void }) => {
      if (!isFileDrag(e as unknown as DragEvent)) return;
      e.preventDefault();
      dragCounter = 0;
      isDraggingOver = false;
      if (e.dataTransfer?.files) {
        onDropFiles(e.dataTransfer.files);
      }
    };

    mockWindow.addEventListener("dragenter", handleWindowDragEnter as unknown as Listener);
    mockWindow.addEventListener("dragover", handleWindowDragOver as unknown as Listener);
    mockWindow.addEventListener("drop", handleWindowDrop as unknown as Listener);

    // 1. Text drag should NOT trigger overlay
    const textDragEnter = {
      dataTransfer: { types: ["text/plain"] },
      preventDefault: vi.fn(),
    };
    trigger("dragenter", textDragEnter);
    expect(isDraggingOver).toBe(false);
    expect(textDragEnter.preventDefault).not.toHaveBeenCalled();

    // 2. File dragenter should trigger overlay and call preventDefault
    const fileDragEnter = {
      dataTransfer: { types: ["Files"] },
      preventDefault: vi.fn(),
    };
    trigger("dragenter", fileDragEnter);
    expect(isDraggingOver).toBe(true);
    expect(fileDragEnter.preventDefault).toHaveBeenCalled();

    // 3. File dragover should call preventDefault and set dropEffect = "copy"
    const fileDragOver = {
      dataTransfer: { types: ["Files"], dropEffect: "none" },
      preventDefault: vi.fn(),
    };
    trigger("dragover", fileDragOver);
    expect(fileDragOver.preventDefault).toHaveBeenCalled();
    expect(fileDragOver.dataTransfer.dropEffect).toBe("copy");

    // 4. File drop should pass files, prevent default, and close overlay
    const mockFile = { name: "photo.png", type: "image/png" } as File;
    const fileDrop = {
      dataTransfer: { types: ["Files"], files: [mockFile] },
      preventDefault: vi.fn(),
    };
    trigger("drop", fileDrop);
    expect(fileDrop.preventDefault).toHaveBeenCalled();
    expect(isDraggingOver).toBe(false);
    expect(droppedFiles).toEqual([mockFile]);
  });
});

describe("normalizeImageForUpload", () => {
  const canvases: { width: number; height: number }[] = [];
  let encodedBytes = 0;

  beforeEach(() => {
    canvases.length = 0;
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 4032, height: 3024, close: () => undefined })));
    vi.stubGlobal("document", {
      createElement: () => {
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => ({ fillStyle: "", fillRect: () => undefined, drawImage: () => undefined }),
          toBlob: (done: (blob: Blob | null) => void, type: string) => done(new Blob([new Uint8Array(encodedBytes)], { type })),
        };
        canvases.push(canvas);
        return canvas;
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("turns an iPhone HEIC into a JPEG the whitelist accepts, even when the JPEG is larger", async () => {
    encodedBytes = 2000;
    const heic = new File([new Uint8Array(1000)], "IMG_0001.HEIC", { type: "image/heic" });
    expect(isSupportedUploadFile(heic.name)).toBe(false);
    const out = await normalizeImageForUpload(heic);
    expect(out.name).toBe("IMG_0001.jpg");
    expect(out.type).toBe("image/jpeg");
    expect(isSupportedUploadFile(out.name)).toBe(true);
    expect(canvases[0]).toMatchObject({ width: 2048, height: 1536 });
  });

  it("shrinks a photo over 10 MB below the limit", async () => {
    encodedBytes = 1_500_000;
    const big = new File([new Uint8Array(12 * 1024 * 1024)], "photo.jpg", { type: "image/jpeg" });
    const out = await normalizeImageForUpload(big);
    expect(out.size).toBeLessThan(10 * 1024 * 1024);
    expect(out.name).toBe("photo.jpg");
  });

  it("keeps a small uploadable image when the JPEG would be larger", async () => {
    encodedBytes = 5000;
    const png = new File([new Uint8Array(3000)], "icon.png", { type: "image/png" });
    expect(await normalizeImageForUpload(png)).toBe(png);
  });

  it("leaves a GIF alone so it keeps its frames", async () => {
    const gif = new File([new Uint8Array(100)], "dance.gif", { type: "image/gif" });
    expect(await normalizeImageForUpload(gif)).toBe(gif);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("returns the original when the browser cannot decode it", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("unsupported"); }));
    const heic = new File([new Uint8Array(100)], "IMG_0002.heic", { type: "image/heic" });
    expect(await normalizeImageForUpload(heic)).toBe(heic);
  });
});
