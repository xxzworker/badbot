// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { BotId, BotView, RoomView } from "@pibot/protocol";
import type { ChatMessage, ConversationKey, ConversationState, SidebarPreview } from "../types.js";
import { useUnreadCounts, type UnreadCountsResult } from "./useUnreadCounts.js";
import { LAST_READ_STORAGE_KEY } from "../utils/unread.js";

/**
 * qa-web-state: the unread hook as the sidebar and the desktop badge use it.
 *
 * Mounting is the upgrade path: every conversation known at mount starts read at its newest
 * message, so the first render of every test is the "already read" baseline and the assertions
 * always feed a newer reply afterwards — the only thing that may raise a pill.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface HarnessProps {
  bots: BotView[];
  rooms: RoomView[];
  conversations: Partial<Record<ConversationKey, ConversationState>>;
  previews: Partial<Record<string, SidebarPreview>>;
  activeKey: ConversationKey | null;
  mutedBots?: BotId[];
}

let latest: UnreadCountsResult | null = null;

function resetLatest(): void {
  latest = null;
}

const Harness: React.FC<HarnessProps> = ({ bots, rooms, conversations, previews, activeKey, mutedBots }) => {
  latest = useUnreadCounts({ bots, rooms, conversations, previews, activeKey, mutedBots });
  return null;
};

function conversation(messages: ChatMessage[]): ConversationState {
  return {
    messages,
    tools: {},
    streamingMessageId: null,
    draft: "",
    historyLoaded: true,
    hasMoreHistory: false,
    loadingEarlier: false,
  };
}

function reply(id: string, botId: string, text: string, createdAt: number, roomId?: string): ChatMessage {
  return { id, botId, role: "assistant", text, createdAt, ...(roomId !== undefined ? { roomId } : {}) };
}

const bots: BotView[] = [
  { id: "bot-a", name: "管家", state: "idle", activeJobs: 0 },
  { id: "bot-b", name: "工人", state: "idle", activeJobs: 0 },
];
const rooms: RoomView[] = [
  {
    id: "room-1",
    name: "研发群",
    memberIds: ["bot-a", "bot-b"],
    adminId: "bot-a",
    speakingBotIds: [],
    queue: [],
    paused: false,
  },
];

const baseline: HarnessProps = {
  bots,
  rooms,
  conversations: {
    "bot:bot-a": conversation([reply("a-old", "bot-a", "早上好", 100)]),
    "bot:bot-b": conversation([reply("b-old", "bot-b", "工人的旧话", 100)]),
    "room:room-1": conversation([reply("r-old", "bot-b", "群里早上好", 100, "room-1")]),
  },
  previews: {},
  activeKey: null,
};

let container: HTMLDivElement;
let root: Root;

async function render(props: HarnessProps): Promise<void> {
  await act(async () => {
    root.render(<Harness {...props} />);
  });
}

beforeEach(() => {
  localStorage.clear();
  latest = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete window.pibotDesktop;
  delete window.pibotAndroid;
  document.title = "";
  Reflect.deleteProperty(navigator, "setAppBadge");
  Reflect.deleteProperty(navigator, "clearAppBadge");
});

describe("useUnreadCounts", () => {
  it("starts read, then counts only the conversation that got a newer reply", async () => {
    await render(baseline);
    expect(latest?.counts).toEqual({ "bot:bot-a": 0, "bot:bot-b": 0, "room:room-1": 0 });

    await render({
      ...baseline,
      conversations: {
        ...baseline.conversations,
        "room:room-1": conversation([
          reply("r-old", "bot-b", "群里早上好", 100, "room-1"),
          reply("r-new", "bot-b", "群里的新回答", 200, "room-1"),
        ]),
      },
    });
    expect(latest?.counts["room:room-1"]).toBe(1);
    expect(latest?.counts["bot:bot-a"]).toBe(0);
    expect(latest?.counts["bot:bot-b"]).toBe(0);

    await render({
      ...baseline,
      conversations: {
        ...baseline.conversations,
        "room:room-1": conversation([
          reply("r-old", "bot-b", "群里早上好", 100, "room-1"),
          reply("r-new", "bot-b", "群里的新回答", 200, "room-1"),
        ]),
        "bot:bot-a": conversation([reply("a-old", "bot-a", "早上好", 100), reply("a-new", "bot-a", "私聊的新回答", 300)]),
      },
    });
    expect(latest?.counts).toEqual({ "bot:bot-a": 1, "bot:bot-b": 0, "room:room-1": 1 });
  });

  it("marks one conversation read without touching the other", async () => {
    await render(baseline);
    await render({
      ...baseline,
      conversations: {
        ...baseline.conversations,
        "bot:bot-a": conversation([reply("a-old", "bot-a", "早上好", 100), reply("a-new", "bot-a", "私聊的新回答", 300)]),
        "room:room-1": conversation([
          reply("r-old", "bot-b", "群里早上好", 100, "room-1"),
          reply("r-new", "bot-b", "群里的新回答", 200, "room-1"),
          reply("a-mid", "bot-a", "群里插一句", 250, "room-1"),
        ]),
      },
    });
    expect(latest?.counts["room:room-1"]).toBe(2);
    expect(latest?.counts["bot:bot-a"]).toBe(1);

    act(() => latest?.markRead("room:room-1"));
    expect(latest?.counts["room:room-1"]).toBe(0);
    expect(latest?.counts["bot:bot-a"]).toBe(1);

    // A reply that lands after the mark is unread again.
    await render({
      ...baseline,
      conversations: {
        ...baseline.conversations,
        "bot:bot-a": conversation([reply("a-old", "bot-a", "早上好", 100), reply("a-new", "bot-a", "私聊的新回答", 300)]),
        "room:room-1": conversation([reply("r-later", "bot-b", "更晚的一句", 400, "room-1")]),
      },
    });
    expect(latest?.counts["room:room-1"]).toBe(1);
  });

  it("never counts a bot's reply inside a group chat as that bot's direct message", async () => {
    await render(baseline);
    await render({
      ...baseline,
      conversations: {
        ...baseline.conversations,
        "room:room-1": conversation([
          reply("r-old", "bot-b", "群里早上好", 100, "room-1"),
          reply("r-bot-a", "bot-a", "管家在群里说", 200, "room-1"),
        ]),
      },
    });
    expect(latest?.counts["room:room-1"]).toBe(1);
    expect(latest?.counts["bot:bot-a"]).toBe(0);
    expect(latest?.counts["bot:bot-b"]).toBe(0);
  });

  it("uses the server preview for a conversation whose history is not loaded", async () => {
    const noRoomHistory: HarnessProps = {
      ...baseline,
      conversations: { "bot:bot-a": baseline.conversations["bot:bot-a"]!, "bot:bot-b": baseline.conversations["bot:bot-b"]! },
    };
    await render({ ...noRoomHistory, previews: { "room:room-1": { text: "群里的旧话", time: 100 } } });
    expect(latest?.counts["room:room-1"]).toBe(0);
    await render({ ...noRoomHistory, previews: { "room:room-1": { text: "群里的新一句", time: 500 } } });
    expect(latest?.counts["room:room-1"]).toBe(1);
    expect(latest?.counts["bot:bot-a"]).toBe(0);
    // A silent preview is not an answer: the room shows no pill for it.
    await render({ ...noRoomHistory, previews: { "room:room-1": { text: "NO_REPLY", time: 900 } } });
    expect(latest?.counts["room:room-1"]).toBe(0);
  });

  it("keeps the desktop badge total over unmuted conversations only", async () => {
    const setUnread = vi.fn();
    window.pibotDesktop = {
      isDesktop: true,
      setUnread,
      notificationsEnabled: async () => true,
      show: () => undefined,
      settings: async () => ({ openAtLogin: false, launchMinimized: false, closeToTray: false, notificationsEnabled: true }),
      setSetting: async () => ({ openAtLogin: false, launchMinimized: false, closeToTray: false, notificationsEnabled: true }),
      onNavigate: () => () => undefined,
      onResume: () => () => undefined,
    };
    await render(baseline);
    await render({
      ...baseline,
      mutedBots: ["bot-b"],
      conversations: {
        "bot:bot-a": conversation([reply("a-old", "bot-a", "早上好", 100), reply("a1", "bot-a", "私聊一", 200), reply("a2", "bot-a", "私聊二", 300)]),
        "bot:bot-b": conversation([reply("b-old", "bot-b", "工人的旧话", 100), reply("b1", "bot-b", "工人的一句", 400)]),
        "room:room-1": conversation([reply("r-old", "bot-b", "群里早上好", 100, "room-1"), reply("r1", "bot-b", "群里的一句", 500, "room-1")]),
      },
    });
    expect(latest?.counts).toEqual({ "bot:bot-a": 2, "bot:bot-b": 1, "room:room-1": 1 });
    // bot-a 2 + room 1; bot-b's own unread reply is muted, so the badge leaves it out.
    expect(setUnread.mock.calls.at(-1)?.[0]).toBe(3);
  });

  it("updates document.title and the PWA app badge when running in a browser", async () => {
    const setAppBadge = vi.fn(async () => undefined);
    const clearAppBadge = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "setAppBadge", { configurable: true, value: setAppBadge });
    Object.defineProperty(navigator, "clearAppBadge", { configurable: true, value: clearAppBadge });

    await render(baseline);
    expect(document.title).toBe("BadBot");
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).not.toHaveBeenCalled();

    await render({
      ...baseline,
      mutedBots: ["bot-b"],
      conversations: {
        "bot:bot-a": conversation([reply("a-old", "bot-a", "早上好", 100), reply("a1", "bot-a", "私聊一", 200), reply("a2", "bot-a", "私聊二", 300)]),
        "bot:bot-b": conversation([reply("b-old", "bot-b", "工人的旧话", 100), reply("b1", "bot-b", "工人的一句", 400)]),
        "room:room-1": conversation([reply("r-old", "bot-b", "群里早上好", 100, "room-1"), reply("r1", "bot-b", "群里的一句", 500, "room-1")]),
      },
    });
    expect(document.title).toBe("(3) BadBot");
    expect(setAppBadge).toHaveBeenCalledWith(3);

    act(() => {
      latest?.markRead("bot:bot-a");
      latest?.markRead("room:room-1");
    });
    expect(document.title).toBe("BadBot");
    expect(clearAppBadge).toHaveBeenCalledTimes(2);
  });

  it("leaves document.title and the PWA badge alone on desktop", async () => {
    const setUnread = vi.fn();
    const setAppBadge = vi.fn(async () => undefined);
    const clearAppBadge = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "setAppBadge", { configurable: true, value: setAppBadge });
    Object.defineProperty(navigator, "clearAppBadge", { configurable: true, value: clearAppBadge });
    document.title = "桌面标题";
    window.pibotDesktop = {
      isDesktop: true,
      setUnread,
      notificationsEnabled: async () => true,
      show: () => undefined,
      settings: async () => ({ openAtLogin: false, launchMinimized: false, closeToTray: false, notificationsEnabled: true }),
      setSetting: async () => ({ openAtLogin: false, launchMinimized: false, closeToTray: false, notificationsEnabled: true }),
      onNavigate: () => () => undefined,
      onResume: () => () => undefined,
    };

    await render(baseline);
    await render({
      ...baseline,
      conversations: {
        ...baseline.conversations,
        "bot:bot-a": conversation([reply("a-old", "bot-a", "早上好", 100), reply("a1", "bot-a", "私聊一", 200)]),
      },
    });
    expect(setUnread.mock.calls.at(-1)?.[0]).toBe(1);
    expect(document.title).toBe("桌面标题");
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
  });

  it("routes the unread badge to the Android bridge", async () => {
    const setUnread = vi.fn();
    window.pibotAndroid = {
      isAndroid: () => true,
      notify: vi.fn(),
      setUnread,
      notificationsEnabled: () => true,
      changeServer: () => undefined,
    };
    document.title = "Android 标题";
    await render(baseline);
    await render({
      ...baseline,
      conversations: {
        ...baseline.conversations,
        "bot:bot-a": conversation([reply("a-old", "bot-a", "早上好", 100), reply("a1", "bot-a", "新消息", 200)]),
      },
    });
    expect(setUnread.mock.calls.at(-1)?.[0]).toBe(1);
    expect(document.title).toBe("Android 标题");
  });

  it("persists the read anchors so a reload keeps what was read", async () => {
    await render(baseline);
    const withNewReply: HarnessProps = {
      ...baseline,
      conversations: {
        ...baseline.conversations,
        "room:room-1": conversation([
          reply("r-old", "bot-b", "群里早上好", 100, "room-1"),
          reply("r-new", "bot-b", "新的一句", 200, "room-1"),
        ]),
      },
    };
    await render(withNewReply);
    act(() => latest?.markRead("room:room-1"));
    const stored: unknown = JSON.parse(localStorage.getItem(LAST_READ_STORAGE_KEY) ?? "{}");
    expect(stored).toMatchObject({ "room:room-1": 200 });

    // Remounting with the same state (a page reload) keeps the conversation read.
    act(() => root.unmount());
    root = createRoot(container);
    resetLatest();
    await render(withNewReply);
    expect(latest?.counts["room:room-1"]).toBe(0);
  });
});
