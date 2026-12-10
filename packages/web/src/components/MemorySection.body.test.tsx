// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotView, MemoryListResult } from "@pibot/protocol";
import { FeedbackProvider } from "../ui/index.js";
import { MemorySection } from "./MemorySection.js";

const api = vi.hoisted(() => ({
  getMemories: vi.fn(),
  getNoteBody: vi.fn(),
  saveNoteBody: vi.fn(),
  saveMemoryNotes: vi.fn(),
}));
vi.mock("../api/index.js", () => ({ api }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bots: BotView[] = [{ id: "a", name: "助手", state: "idle", activeJobs: 0 }];
const data: MemoryListResult = {
  memories: [
    { id: "m", botId: "a", scope: "bot", kind: "note", text: "[项目] 官网改版背景", createdAt: 1, updatedAt: 1, bodyChars: 1234 },
    { id: "n", botId: "a", scope: "bot", kind: "note", text: "[偏好] 回答简短", createdAt: 2, updatedAt: 2 },
  ],
  usage: { userChars: 0, userMax: 1500, botChars: { a: 20 }, botMax: 2500 },
};
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  api.getMemories.mockReset().mockResolvedValue(data);
  api.getNoteBody.mockReset().mockResolvedValue({ body: "第一段\n第二段" });
  api.saveNoteBody.mockReset().mockResolvedValue(undefined);
  api.saveMemoryNotes.mockReset().mockResolvedValue(undefined);
  // jsdom has no modal dialogs; the confirm needs one.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<FeedbackProvider><MemorySection botId="a" bots={bots} /></FeedbackProvider>));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

function button(label: string, within: ParentNode = container): HTMLButtonElement {
  const found = [...within.querySelectorAll("button")].find((node) => node.textContent === label);
  expect(found, label).toBeDefined();
  return found!;
}

function enter(text: string): void {
  const textarea = container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function openBody(): Promise<HTMLDetailsElement> {
  const details = container.querySelector<HTMLDetailsElement>(".memory-note-body")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  return details;
}

it("folds a note's body under its line and fetches it only when opened", async () => {
  const bodies = container.querySelectorAll(".memory-note-body");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]?.querySelector("summary")?.textContent).toBe("正文 · 1,234 字");
  expect(api.getNoteBody).not.toHaveBeenCalled();
  const details = await openBody();
  expect(api.getNoteBody).toHaveBeenCalledWith("m");
  expect(details.querySelector(".memory-note-body__text")?.textContent).toBe("第一段\n第二段");
});

it("edits the body in place and reloads the list", async () => {
  await openBody();
  await act(async () => button("编辑正文").click());
  expect(container.querySelector("textarea")!.value).toBe("第一段\n第二段");
  enter("改过的正文");
  await act(async () => button("保存").click());
  expect(api.saveNoteBody).toHaveBeenCalledWith("m", "改过的正文");
  expect(api.getMemories).toHaveBeenCalledTimes(2);
  expect(container.querySelector(".memory-note-body__text")?.textContent).toBe("改过的正文");
});

it("asks before a notebook save takes a body with its line", async () => {
  const edit = [...container.querySelectorAll("button")].filter((node) => node.textContent === "编辑")[1];
  await act(async () => edit!.click());
  enter("## 偏好\n- 回答简短");
  await act(async () => button("保存").click());
  const dialog = container.querySelector("dialog")!;
  expect(dialog.textContent).toContain("「官网改版背景」有正文，保存后正文会一起删除");
  await act(async () => button("取消", dialog).click());
  expect(api.saveMemoryNotes).not.toHaveBeenCalled();

  await act(async () => button("保存").click());
  await act(async () => button("删除并保存", dialog).click());
  expect(api.saveMemoryNotes).toHaveBeenCalledWith({ scope: "bot", botId: "a", remove: ["m"], add: [] });
});
