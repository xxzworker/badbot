// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { BotView, RoomView, SearchHit } from "@pibot/protocol";

const search = vi.fn<(query: string) => Promise<{ query: string; hits: SearchHit[] }>>();

vi.mock("../api/index.js", () => ({
  api: { search: (query: string) => search(query) },
}));

import { MobileSearchPanel } from "./MobileSearchPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bots: BotView[] = [
  { id: "butler", name: "管家 Bot", state: "idle", activeJobs: 0, lastMessageAt: Date.now() - 60_000 },
  { id: "scholar", name: "研究员", state: "idle", activeJobs: 0, lastMessageAt: Date.now() - 120_000 },
];

const rooms: RoomView[] = [
  {
    id: "weekend",
    name: "周末出游",
    memberIds: ["butler", "scholar"],
    adminId: "butler",
    speakingBotIds: [],
    queue: [],
    paused: false,
  },
];

function hit(overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    botId: "butler",
    role: "assistant",
    snippet: "管家已经把部署脚本写好。",
    highlights: [[0, 2]],
    createdAt: Date.now() - 3_600_000,
    archived: false,
    messageId: "m-1",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onJump = vi.fn();

beforeEach(() => {
  search.mockReset();
  search.mockResolvedValue({ query: "", hits: [] });
  onClose.mockClear();
  onJump.mockClear();
  localStorage.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render(): void {
  act(() => {
    root.render(
      <div className="sidebar">
        <header className="rail-modern-header">列表头</header>
        <nav className="rail-bot-list">会话列表</nav>
        <MobileSearchPanel bots={bots} rooms={rooms} leaving={false} onClose={onClose} onJump={onJump} />
      </div>,
    );
  });
}

function reopen(): void {
  act(() => root.unmount());
  root = createRoot(container);
  render();
}

function inputEl(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>("input[role='searchbox']");
  if (input === null) throw new Error("searchbox not rendered");
  return input;
}

function type(value: string): void {
  const input = inputEl();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function settleSearch(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
}

describe("mobile search panel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is an in-place field that focuses itself and covers the list without a dialog", () => {
    render();

    expect(container.querySelector(".search-palette-backdrop")).toBeNull();
    expect(container.querySelector("[role='dialog']")).toBeNull();
    const input = inputEl();
    expect(input.type).toBe("search");
    expect(input.getAttribute("aria-label")).toBe("搜索");
    expect(document.activeElement).toBe(input);
    // The list behind the panel leaves the tab order and the hit test while it is open.
    expect(container.querySelector(".rail-modern-header")?.hasAttribute("inert")).toBe(true);
    expect(container.querySelector(".rail-bot-list")?.hasAttribute("inert")).toBe(true);
  });

  it("closes from the back arrow and from Escape", () => {
    render();

    act(() => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='关闭搜索']")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      inputEl().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("shows conversation shortcuts before anything is typed", () => {
    render();

    expect(container.querySelector(".rail-search-section-title")?.textContent).toBe("常用助手");
    const names = Array.from(container.querySelectorAll(".rail-search-bot-name")).map((el) => el.textContent);
    expect(names).toEqual(["管家 Bot", "研究员"]);

    act(() => {
      container.querySelectorAll<HTMLButtonElement>(".rail-search-bot")[1]?.click();
    });
    expect(onJump).toHaveBeenCalledWith("scholar");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the conversations it opened under 最近 and forgets them on 清除", () => {
    localStorage.setItem(
      "pibot.search.recent",
      JSON.stringify([{ kind: "room", id: "weekend" }, { kind: "bot", id: "butler" }]),
    );
    render();

    expect(container.querySelector(".rail-search-section-title")?.textContent).toBe("最近清除");
    const rows = Array.from(container.querySelectorAll(".rail-search-row .rail-bot-name")).map(
      (el) => el.textContent,
    );
    expect(rows).toEqual(["周末出游", "管家 Bot"]);

    act(() => {
      container.querySelector<HTMLButtonElement>(".rail-search-row")?.click();
    });
    expect(onJump).toHaveBeenCalledWith("", undefined, "weekend");

    const clear = container.querySelector<HTMLButtonElement>(".rail-search-section-action");
    expect(clear?.textContent).toBe("清除");
    act(() => {
      clear?.click();
    });
    expect(container.querySelector(".rail-search-section-title")?.textContent).toBe("常用助手");
    expect(localStorage.getItem("pibot.search.recent")).toBeNull();
  });

  it("drops stored targets whose conversation no longer exists", () => {
    localStorage.setItem(
      "pibot.search.recent",
      JSON.stringify([{ kind: "bot", id: "deleted-bot" }, { kind: "room", id: "weekend" }]),
    );
    render();

    const rows = Array.from(container.querySelectorAll(".rail-search-row .rail-bot-name")).map(
      (el) => el.textContent,
    );
    expect(rows).toEqual(["周末出游"]);
  });

  it("remembers a message hit's conversation too", async () => {
    search.mockResolvedValue({ query: "管家", hits: [hit({ botId: "scholar" })] });
    render();

    expect(container.querySelector(".rail-search-section-title")?.textContent).toBe("常用助手");
    type("管家");
    await settleSearch();
    act(() => {
      container.querySelector<HTMLButtonElement>(".rail-search-hit")?.click();
    });

    reopen();
    const names = Array.from(container.querySelectorAll(".rail-search-row .rail-bot-name")).map(
      (el) => el.textContent,
    );
    expect(names).toEqual(["研究员"]);
  });

  it("groups name matches under 对话 and body matches under 消息, both highlighted", async () => {
    search.mockResolvedValue({ query: "管家", hits: [hit()] });
    render();

    type("管家");
    await settleSearch();

    const groups = Array.from(container.querySelectorAll(".rail-search-section-title")).map((el) => el.textContent);
    expect(groups).toEqual(["对话", "消息"]);
    expect(search).toHaveBeenCalledWith("管家");

    const chatRow = container.querySelector(".rail-search-row");
    expect(chatRow?.querySelector(".rail-bot-name mark")?.textContent).toBe("管家");

    const snippet = container.querySelector(".rail-search-hit-snippet");
    expect(snippet?.querySelector("mark")?.textContent).toBe("管家");
    expect(container.querySelector(".rail-search-hit-chat")?.textContent).toBe("管家 Bot");
    expect(container.querySelector(".rail-search-hit-time")?.textContent).not.toBe("");
  });

  it("jumps to the conversation or the message behind a result and closes", async () => {
    search.mockResolvedValue({
      query: "管家",
      hits: [hit(), hit({ botId: "scholar", roomId: "weekend", messageId: "m-2" })],
    });
    render();

    type("管家");
    await settleSearch();

    act(() => {
      container.querySelector<HTMLButtonElement>(".rail-search-row")?.click();
    });
    expect(onJump).toHaveBeenCalledWith("butler");
    expect(onClose).toHaveBeenCalledTimes(1);

    const hits = container.querySelectorAll<HTMLButtonElement>(".rail-search-hit");
    act(() => {
      hits[1]?.click();
    });
    expect(onJump).toHaveBeenLastCalledWith("scholar", "m-2", "weekend", expect.any(Number));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("says 没有找到结果 once the query matches nothing", async () => {
    search.mockResolvedValue({ query: "xyz", hits: [] });
    render();

    type("xyz");
    await settleSearch();

    expect(container.querySelector(".rail-search-empty-text")?.textContent).toBe("没有找到结果");
  });

  it("clears the query from its clear button and leaves the field focused", async () => {
    search.mockResolvedValue({ query: "管家", hits: [hit()] });
    render();

    type("管家");
    await settleSearch();
    const clear = container.querySelector<HTMLButtonElement>("button[aria-label='清空搜索']");
    expect(clear).not.toBeNull();

    act(() => {
      clear?.click();
    });
    expect(inputEl().value).toBe("");
    expect(document.activeElement).toBe(inputEl());
  });
});
