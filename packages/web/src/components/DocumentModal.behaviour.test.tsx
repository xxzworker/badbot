// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Attachment } from "@pibot/protocol";
import { DocumentModal } from "./DocumentModal.js";
import { MAX_PREVIEW_LINES } from "../utils/documentViewer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
let resolveFetch: (response: Response) => void;
const fetchDocument = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
const revoke = vi.fn();
const attachment: Attachment = { kind: "file", name: "报告.pdf", url: "/media/report.pdf", size: 24_576 };

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  fetchDocument.mockClear();
  revoke.mockClear();
  vi.stubGlobal("fetch", fetchDocument);
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL = vi.fn(() => "blob:pdf-preview");
    static override revokeObjectURL = revoke;
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function load(att: Attachment = attachment, onClose: () => void = () => {}): Promise<void> {
  act(() => root.render(<DocumentModal open attachment={att} onClose={onClose} />));
  await act(async () => resolveFetch({
    ok: true,
    blob: async () => new Blob(["pdf"]),
    text: async () => "",
  } as Response));
}

it("loads a PDF once with toolbar hidden and keeps the completed preview visible", async () => {
  await load();
  expect(fetchDocument).toHaveBeenCalledTimes(1);
  expect(container.querySelector("iframe")?.getAttribute("src")).toBe(
    "blob:pdf-preview#toolbar=0&navpanes=0&view=FitH",
  );
  expect(container.textContent).not.toContain("新标签页打开");
  expect(container.textContent).not.toContain("复制");
  expect(revoke).not.toHaveBeenCalled();
});

it("releases the PDF object URL when the preview unmounts", async () => {
  await load();
  act(() => root.unmount());
  root = createRoot(container);
  expect(revoke).toHaveBeenCalledWith("blob:pdf-preview");
});

it("renders the clean PDF fallback card on phone width without fetching the blob", () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
  act(() => root.render(<DocumentModal open attachment={attachment} onClose={() => {}} />));
  expect(fetchDocument).not.toHaveBeenCalled();
  expect(container.querySelector("iframe")).toBeNull();
  const fallback = container.querySelector(".document-modal-pdf-fallback");
  expect(fallback).not.toBeNull();
  expect(fallback?.textContent).toContain("报告.pdf");
  expect(fallback?.textContent).toContain("PDF · 24.0 KB");
  expect(fallback?.querySelector("a[download='报告.pdf']")).not.toBeNull();
});

it("renders the clean PDF fallback card when the environment disables inline PDF viewing", () => {
  vi.stubGlobal("navigator", { ...navigator, pdfViewerEnabled: false });
  act(() => root.render(<DocumentModal open attachment={attachment} onClose={() => {}} />));
  expect(fetchDocument).not.toHaveBeenCalled();
  expect(container.querySelector("iframe")).toBeNull();
  const fallback = container.querySelector(".document-modal-pdf-fallback");
  expect(fallback).not.toBeNull();
  expect(fallback?.textContent).toContain("报告.pdf");
});

it("shows Copy action for code/text, caps oversized text, and closes on Escape or backdrop", async () => {
  const onClose = vi.fn();
  const lines = Array.from({ length: MAX_PREVIEW_LINES + 25 }, (_, i) => `row-${i + 1}`).join("\n");
  const textAtt: Attachment = { kind: "file", name: "big.log", url: "/media/big.log", size: 102_400 };
  act(() => root.render(<DocumentModal open attachment={textAtt} onClose={onClose} />));
  await act(async () => resolveFetch({ ok: true, text: async () => lines } as Response));

  expect(container.textContent).toContain("复制");
  expect(container.querySelectorAll(".document-modal-line-number")).toHaveLength(MAX_PREVIEW_LINES);
  const banner = container.querySelector(".document-modal-truncated");
  expect(banner?.textContent).toContain(`文件较大，仅显示前 ${MAX_PREVIEW_LINES} 行`);
  expect(banner?.querySelector("a[download='big.log']")?.textContent).toBe("下载");

  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);

  const body = container.querySelector(".document-modal__body") as HTMLElement;
  act(() => {
    body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(2);
});
