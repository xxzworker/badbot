// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Attachment } from "@pibot/protocol";

const uploads = vi.hoisted(() => ({
  pending: [] as { resolve: (attachment: Attachment) => void; reject: (error: Error) => void }[],
  names: [] as string[],
}));
vi.mock("../api/index.js", () => ({
  api: {
    getSkills: async () => ({ skills: [] }),
    uploadMedia: (file: File) => {
      uploads.names.push(file.name);
      return new Promise<Attachment>((resolve, reject) => uploads.pending.push({ resolve, reject }));
    },
  },
}));
import { ChatInput } from "./ChatInput.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const onSend = vi.fn(() => true);

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  localStorage.clear();
  uploads.pending.length = 0;
  uploads.names.length = 0;
  onSend.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<ChatInput botId="bot-x" botState="idle" onSend={onSend} onDraftChange={() => {}} onAbort={() => {}} />));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function type(value: string): HTMLTextAreaElement {
  const textarea = container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return textarea;
}
function pasteFiles(...files: (string | File)[]): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  const list = files.map((file) => typeof file === "string" ? new File(["x"], file) : file);
  Object.defineProperty(event, "clipboardData", { value: { files: list } });
  act(() => container.querySelector("textarea")!.dispatchEvent(event));
}
function sized(name: string, bytes: number): File {
  const file = new File(["x"], name);
  Object.defineProperty(file, "size", { value: bytes });
  return file;
}
function enter(): void {
  act(() => container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}

it("waits for uploads before sending with Enter", async () => {
  const textarea = type("请看附件");
  pasteFiles("slow.txt");
  enter();
  expect(onSend).not.toHaveBeenCalled();
  expect(textarea.value).toBe("请看附件");
  await act(async () => uploads.pending[0]!.resolve({ kind: "file", url: "/media/slow.txt" }));
  enter();
  expect(onSend).toHaveBeenCalledWith("请看附件", [{ kind: "file", url: "/media/slow.txt" }]);
});

it("keeps sending disabled until every overlapping upload finishes", async () => {
  type("两个附件");
  pasteFiles("one.txt");
  pasteFiles("two.txt");
  await act(async () => uploads.pending[0]!.resolve({ kind: "file", url: "/media/one.txt" }));
  expect(container.querySelector('[aria-label="文件上传中"]')).not.toBeNull();
  enter();
  expect(onSend).not.toHaveBeenCalled();
  await act(async () => uploads.pending[1]!.resolve({ kind: "file", url: "/media/two.txt" }));
  enter();
  expect(onSend).toHaveBeenCalledWith("两个附件", [
    { kind: "file", url: "/media/one.txt" }, { kind: "file", url: "/media/two.txt" },
  ]);
});

it("keeps successful attachments when another file in the batch fails", async () => {
  type("请看成功的附件");
  pasteFiles("good.txt", "bad.txt");
  await act(async () => {
    uploads.pending[0]!.resolve({ kind: "file", url: "/media/good.txt" });
    uploads.pending[1]!.reject(new Error("文件上传失败"));
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("文件上传失败");
  enter();
  expect(onSend).toHaveBeenCalledWith("请看成功的附件", [{ kind: "file", url: "/media/good.txt" }]);
});

it("sends archives and executables but not unlisted types, with the server's size caps", () => {
  pasteFiles("project.zip", "setup.exe", "disk.iso", "Makefile");
  expect(uploads.names).toEqual(["project.zip", "setup.exe"]);
  uploads.names.length = 0;
  // A video may be 20 MB, anything else 10 MB.
  pasteFiles(sized("clip.mp4", 15 * 1024 * 1024), sized("report.pdf", 15 * 1024 * 1024), sized("big.mp4", 21 * 1024 * 1024));
  expect(uploads.names).toEqual(["clip.mp4"]);
});
