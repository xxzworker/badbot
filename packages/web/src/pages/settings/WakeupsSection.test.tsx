// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { WakeupView } from "@pibot/protocol";

const server = vi.hoisted(() => ({ wakeups: [] as WakeupView[], update: vi.fn(), timezone: vi.fn() }));

vi.mock("../../api/index.js", () => ({
  api: {
    getWakeups: () => Promise.resolve({ wakeups: server.wakeups }),
    testWakeup: () => Promise.resolve(server.wakeups[0]),
    updateWakeup: server.update,
    getTimezone: server.timezone,
  },
}));

import { WakeupsSection } from "./WakeupsSection.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATROL_NOTE = "看看有没有需要我处理的新情况；没有就保持安静";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  server.update.mockReset().mockResolvedValue(undefined);
  server.timezone.mockReset().mockResolvedValue({ timezone: "Asia/Shanghai" });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

async function render(compact: boolean, botId = "main"): Promise<void> {
  await act(async () => {
    root.render(<WakeupsSection botId={botId} compact={compact} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

const wakeup = (over: Partial<WakeupView>): WakeupView => ({
  id: "w1",
  botId: "main",
  at: Date.now() + 3_600_000,
  note: "整理今天的新闻",
  createdAt: Date.now(),
  ...over,
});

const buttons = (root: ParentNode): string[] =>
  [...root.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "");

describe("WakeupsSection compact", () => {
  it.each([{ days: undefined }, { days: [1, 2, 3, 4, 5] }])("edits a task in the configured server zone (days=$days)", async ({ days }) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 10, 17, 23, 30));
    server.wakeups = [wakeup({ at: Date.UTC(2026, 10, 18, 1), ...(days !== undefined ? { days } : {}) })];
    await render(true);
    expect(container.querySelector(".settings-wakeup-time")?.textContent).toBe("今天 09:00");
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-wakeup-open")?.click());
    const input = document.querySelector<HTMLInputElement>('dialog input[type="datetime-local"]');
    expect(input?.value).toBe("2026-11-18T09:00");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "2026-11-18T09:01");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find((node) => node.textContent?.trim() === "保存");
    await act(async () => save?.click());
    expect(server.update).toHaveBeenCalledWith("main", "w1", expect.objectContaining({ at: "2026-11-18 09:01" }));
  });

  it("seeds a new task in the server zone", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 10, 17, 23, 30));
    server.wakeups = [];
    await render(true);
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-wakeup-add__row")?.click());
    expect(document.querySelector<HTMLInputElement>('dialog input[type="datetime-local"]')?.value).toBe("2026-11-18T08:30");
    expect(document.querySelector("dialog")?.textContent).toContain("服务器时区：Asia/Shanghai");
  });

  it("keeps editing disabled when the timezone cannot be loaded and allows retry", async () => {
    server.wakeups = [wakeup({})];
    server.timezone.mockRejectedValueOnce(new Error("无法加载时区"));
    await render(true);
    expect(container.textContent).toContain("无法加载时区");
    expect(container.querySelector<HTMLButtonElement>(".settings-wakeup-add__row")?.disabled).toBe(true);
    const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === "重试");
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    expect(container.querySelector<HTMLButtonElement>(".settings-wakeup-add__row")?.disabled).toBe(false);
  });

  it("closes the previous bot's editor when switching bots", async () => {
    server.wakeups = [wakeup({ name: "甲的任务" })];
    await render(true);
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-wakeup-open")?.click());
    expect(document.querySelector("dialog[open]")).not.toBeNull();
    server.wakeups = [];
    await render(true, "other");
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(container.textContent).not.toContain("甲的任务");
  });

  it.each([[1_800_000, "30m"], [5_400_000, "90m"], [90_000, "90s"]])(
    "preserves a %i ms repeat when saving the editor",
    async (repeatMs, every) => {
      server.wakeups = [wakeup({ repeatMs })];
      await render(true);
      await act(async () => container.querySelector<HTMLButtonElement>(".settings-wakeup-open")?.click());
      const save = [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find((node) => node.textContent?.trim() === "保存");
      await act(async () => save?.click());
      expect(server.update).toHaveBeenCalledWith("main", "w1", expect.objectContaining({ every }));
    },
  );

  it("puts the list and the ways to add one in one card, without repeating the page title", async () => {
    server.wakeups = [];
    await render(true);
    const card = container.querySelector(".settings-wakeup-card");
    expect(card).not.toBeNull();
    expect(container.querySelector(".ui-settings-group__title")).toBeNull();
    expect(card?.textContent).toContain("还没有定时任务");
    expect(buttons(card!)).toEqual(expect.arrayContaining(["新建定时任务", expect.stringContaining("定时巡检")]));
  });

  it("drops the patrol shortcut once a patrol exists", async () => {
    server.wakeups = [wakeup({ name: "定时巡检", note: PATROL_NOTE })];
    await render(true);
    expect(container.querySelectorAll(".settings-wakeup-add__row")).toHaveLength(1);
  });

  it("names the row by its title, shows the note under it, and opens the editor with 试跑 and 删除", async () => {
    server.wakeups = [wakeup({ name: "早报", paused: true })];
    await render(true);
    const open = container.querySelector<HTMLButtonElement>(".settings-wakeup-open");
    expect(open?.querySelector(".settings-wakeup-title")?.textContent).toBe("早报");
    expect(open?.querySelector(".settings-wakeup-note")?.textContent).toBe("整理今天的新闻");
    expect(open?.textContent).toContain("已暂停");
    await act(async () => open?.click());
    const dialog = document.querySelector("dialog");
    expect(dialog).not.toBeNull();
    expect(buttons(dialog!)).toEqual(expect.arrayContaining(["删除", "试跑", "取消", "保存"]));
    // Editing an existing task says 暂停, not 创建后先暂停.
    expect(dialog?.textContent).not.toContain("创建后先暂停");
  });

  it("keeps the titled group with header buttons on the settings page", async () => {
    server.wakeups = [];
    await render(false);
    expect(container.querySelector(".settings-wakeup-card")).toBeNull();
    expect(container.textContent).toContain("新建定时任务");
  });

  it("gives phones add rows under the list and keeps the header buttons for pointers", async () => {
    server.wakeups = [wakeup({ name: "早报" })];
    await render(false);
    const group = container.querySelector(".ui-settings-group");
    const phoneAdd = group?.querySelector(".ui-settings-group__body .settings-wakeup-add--phone");
    expect(phoneAdd).not.toBeNull();
    // The rows come after the list, so a phone reads the tasks first and adds at the end.
    expect(group?.querySelector(".settings-wakeup-list")?.compareDocumentPosition(phoneAdd!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(buttons(phoneAdd!)).toEqual(["新建定时任务", expect.stringContaining("定时巡检")]);
    expect(buttons(group!.querySelector(".ui-settings-group__actions")!)).toEqual(["定时巡检", "新建定时任务"]);
  });

  it("opens an editor the phone styles can find, with no description above the fields", async () => {
    server.wakeups = [wakeup({ name: "早报" })];
    await render(false);
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-wakeup-open")?.click());
    const dialog = document.querySelector("dialog.settings-wakeup-dialog");
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector(".ui-modal__desc")).toBeNull();
    // 具体时间 keeps its label for screen readers; phones hide it visually under 时间.
    const time = dialog?.querySelector(".settings-wakeup-time-field");
    expect(time?.querySelector("label")?.textContent).toBe("具体时间");
  });
});
