// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MEMORY_ENTRY_MAX_CHARS, type MemoryListResult, type BotView } from "@pibot/protocol";
import { MemorySection } from "./MemorySection.js";

const save = vi.hoisted(() => vi.fn());
vi.mock("../api/index.js", () => ({ api: {
  getMemories: async () => data,
  saveMemoryNotes: save,
} }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bots: BotView[] = [{ id: "a", name: "助手", state: "idle", activeJobs: 0 }];
const data: MemoryListResult = {
  memories: [
    { id: "m", botId: "a", scope: "bot", kind: "note", text: "[偏好] 已有记忆", createdAt: 1, updatedAt: 1 },
    { id: "n", botId: "a", scope: "bot", kind: "note", text: "要删的", createdAt: 2, updatedAt: 2 },
  ],
  usage: { userChars: 0, userMax: 1500, botChars: { a: 12 }, botMax: 2500 },
};
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  save.mockReset().mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<MemorySection botId="a" bots={bots} />));
  // The bot's notebook is the second; the first is 关于你.
  const edit = [...container.querySelectorAll("button")].filter((node) => node.textContent === "编辑")[1];
  await act(async () => edit!.click());
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((node) => node.textContent === label);
  expect(found, label).toBeDefined();
  return found!;
}

function enter(text: string): HTMLTextAreaElement {
  const textarea = container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return textarea;
}

it("opens the notebook as text and saves only what changed", async () => {
  expect(container.querySelector("textarea")!.value).toBe("## 偏好\n- 已有记忆\n\n## 其他\n- 要删的");
  enter("## 偏好\n- 已有记忆\n- 新的一条");
  await act(async () => button("保存").click());
  expect(save).toHaveBeenCalledWith({ scope: "bot", botId: "a", remove: ["n"], add: ["[偏好] 新的一条"] });
  expect(container.querySelector("textarea")).toBeNull();
});

it("closes without a request when nothing changed", async () => {
  await act(async () => button("保存").click());
  expect(save).not.toHaveBeenCalled();
  expect(container.querySelector("textarea")).toBeNull();
});

it("counts an emoji as one character and stops a line or a notebook that will not fit", async () => {
  const fits = `## 偏好\n- ${"😀".repeat(MEMORY_ENTRY_MAX_CHARS - 5)}`;
  enter(fits);
  expect(container.textContent).toContain(`${String(MEMORY_ENTRY_MAX_CHARS)} / 2,500 字`);
  expect(button("保存").disabled).toBe(false);

  enter(`${fits}😀`);
  expect(container.textContent).toContain(`第 2 行太长了，一条最多 ${String(MEMORY_ENTRY_MAX_CHARS)} 字`);
  expect(button("保存").disabled).toBe(true);

  const lines = Array.from({ length: 9 }, (_, index) => `- ${String(index)}${"字".repeat(MEMORY_ENTRY_MAX_CHARS - 6)}`);
  enter(["## 偏好", ...lines].join("\n"));
  expect(container.textContent).toContain("超出 200 字");
  expect(button("保存").disabled).toBe(true);
});
