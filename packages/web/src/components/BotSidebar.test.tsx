// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { BotView, JobView, RoomView } from "@pibot/protocol";
import { RouterProvider } from "../router/index.js";
import { ROUTES } from "../router/routes.js";
import { writeUiStyle } from "../utils/uiStyle.js";
import { initialChatState } from "../state/chatReducer.js";
import { chatListPresence } from "../utils/presence.js";

const { getTimezone } = vi.hoisted(() => ({ getTimezone: vi.fn() }));
vi.mock("../api/index.js", () => ({ api: { getTimezone }, ApiRequestError: class extends Error {} }));
vi.mock("../auth/AuthContext.js", () => ({
  useAuth: () => ({ profile: { displayName: "管理员", preferences: { mutedBots: [] } } }),
}));

import { BotSidebar } from "./BotSidebar.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

let narrow = false;

beforeEach(() => {
  getTimezone.mockReset().mockResolvedValue({ timezone: "Asia/Shanghai" });
  narrow = false;
  window.matchMedia = ((query: string) => ({
    matches: narrow,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

function bot(id: string, name: string): BotView {
  return { id, name, state: "idle" } as BotView;
}

function room(patch: Partial<RoomView>): RoomView {
  return {
    id: "r1",
    name: "开发群",
    memberIds: ["a", "b"],
    adminId: "a",
    speakingBotIds: [],
    queue: [],
    paused: false,
    ...patch,
  } as RoomView;
}

function mount(
  rooms: RoomView[],
  jobsByBot: Record<string, Record<string, JobView>> = {},
  onCloseSidebar: () => void = () => undefined,
): void {
  const bots = [bot("a", "精简"), bot("b", "健壮")];
  const presenceByKey = chatListPresence({ ...initialChatState, bots, rooms, jobs: jobsByBot });
  act(() => {
    root.render(
      <RouterProvider>
        <BotSidebar
          bots={bots}
          rooms={rooms}
          activeBotId={null}
          isOpen
          presenceByKey={presenceByKey}
          onSelectBot={() => undefined}
          onCloseSidebar={onCloseSidebar}
          onOpenSearch={() => undefined}
        />
      </RouterProvider>,
    );
  });
}

function rowText(selector: string, label: string): string {
  const row = [...container.querySelectorAll(selector)].find((el) => el.getAttribute("aria-label") === label);
  return row?.textContent ?? "";
}

describe("sidebar footer", () => {
  it("shows the next wakeup in the server zone and refreshes after settings", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 10, 17, 23, 30));
    await act(async () => root.render(
      <RouterProvider>
        <BotSidebar bots={[{ ...bot("a", "精简"), nextWakeupAt: Date.UTC(2026, 10, 18, 1) }]} activeBotId={null} isOpen
          onSelectBot={() => undefined} onCloseSidebar={() => undefined} onOpenSearch={() => undefined} />
      </RouterProvider>,
    ));
    expect(container.textContent).toContain("下次唤醒 今天 09:00");
    getTimezone.mockResolvedValue({ timezone: "UTC" });
    await act(async () => {
      window.history.pushState(null, "", "/chat/a");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(container.textContent).toContain("下次唤醒 明天 01:00");
  });

  it("does not claim a browser-local wakeup time when the server zone is unavailable", async () => {
    getTimezone.mockRejectedValueOnce(new Error("offline"));
    await act(async () => root.render(
      <RouterProvider>
        <BotSidebar bots={[{ ...bot("a", "精简"), nextWakeupAt: Date.UTC(2026, 10, 18, 1) }]} activeBotId={null} isOpen
          onSelectBot={() => undefined} onCloseSidebar={() => undefined} onOpenSearch={() => undefined} />
      </RouterProvider>,
    ));
    expect(container.textContent).toContain("已安排唤醒");
    expect(container.textContent).not.toContain("01:00");
  });

  it("keeps the classic footer to the owner's avatar, which opens 设置, and one connection entry", () => {
    writeUiStyle("classic");
    mount([]);
    const footer = container.querySelector(".rail-footer");
    expect(footer?.querySelectorAll("button")).toHaveLength(2);
    expect(footer?.textContent).toContain("连接应用");
    expect(footer?.querySelector(".rail-account-name")).toBeNull();
    const account = footer?.querySelector<HTMLButtonElement>("[aria-label='设置']");
    act(() => account?.click());
    // Straight into 设置: no menu in between that only repeated its sections.
    expect(window.location.pathname).toBe(ROUTES.settings.home);
    expect(container.querySelector("[role='menu']")).toBeNull();
  });

  it("does not add the classic footer to modern", () => {
    writeUiStyle("modern");
    mount([]);
    expect(container.querySelector(".rail-footer")).toBeNull();
    expect(container.querySelector(".rail-connect-btn")).toBeNull();
  });
});

describe("sidebar busy states", () => {
  it("shows a room as busy while one of its members holds the turn, with no activity event yet", () => {
    mount([room({ speakingBotIds: ["a"] })]);
    expect(rowText(".rail-room-row", "进入群聊 开发群")).toContain("精简 正在处理…");
  });

  it("shows a room as busy while a member waits in its queue", () => {
    mount([room({ queue: ["b"] })]);
    expect(rowText(".rail-room-row", "进入群聊 开发群")).toContain("健壮 正在处理…");
  });

  it("marks a bot's own row while it works in a group", () => {
    mount([room({ speakingBotIds: ["a"] })]);
    expect(rowText(".rail-bot-row", "选择 精简")).toContain("在「开发群」里处理…");
    expect(rowText(".rail-bot-row", "选择 健壮")).not.toContain("处理…");
  });

  it("marks a bot's row while a background job is still running", () => {
    mount([], { a: { j1: { id: "j1", botId: "a", kind: "shell", title: "pnpm test", status: "running", startedAt: 1000 } as JobView } });
    expect(rowText(".rail-bot-row", "选择 精简")).toContain("等「pnpm test」跑完");
    expect(rowText(".rail-bot-row", "选择 健壮")).not.toContain("跑完");
  });

  it("shows a job started in a group on the group's row, not on the bot's own", () => {
    mount([room({})], {
      a: { j1: { id: "j1", botId: "a", roomId: "r1", kind: "shell", title: "pnpm test", status: "running", startedAt: 1000 } as JobView },
    });
    expect(rowText(".rail-room-row", "进入群聊 开发群")).toContain("精简 等「pnpm test」跑完");
    expect(rowText(".rail-bot-row", "选择 精简")).not.toContain("跑完");
  });

  it("shows an idle room as idle", () => {
    mount([room({})]);
    expect(rowText(".rail-room-row", "进入群聊 开发群")).not.toContain("正在处理");
  });
});

describe("opening settings from the list", () => {
  it("keeps the phone list page under settings instead of uncovering a stale conversation", () => {
    writeUiStyle("modern");
    narrow = true;
    const onCloseSidebar = vi.fn();
    mount([], {}, onCloseSidebar);
    act(() => container.querySelector<HTMLButtonElement>(".rail-modern-settings-btn")?.click());
    expect(window.location.pathname).toBe(ROUTES.settings.home);
    expect(onCloseSidebar).not.toHaveBeenCalled();
  });

  it("still closes the side list in the wide layout", () => {
    writeUiStyle("modern");
    const onCloseSidebar = vi.fn();
    mount([], {}, onCloseSidebar);
    act(() => container.querySelector<HTMLButtonElement>(".rail-modern-settings-btn")?.click());
    expect(onCloseSidebar).toHaveBeenCalledTimes(1);
  });
});
