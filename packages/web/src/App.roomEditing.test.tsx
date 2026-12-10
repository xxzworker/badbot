// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotView, RoomConfigView, RoomView } from "@pibot/protocol";

const fixtures = vi.hoisted(() => {
  window.history.replaceState(null, "", "/rooms/r?scenario=room-edit");
  return {
    room: { id: "r", name: "测试群", memberIds: ["a", "b"], adminId: "a", speakingBotIds: [], queue: [], paused: false } satisfies RoomView,
    bots: ["a", "b"].map((id) => ({ id, name: id, state: "idle", activeJobs: 0 } satisfies BotView)),
    getRooms: vi.fn<() => Promise<{ rooms: RoomConfigView[] }>>(),
    updateRoom: vi.fn(),
  };
});
vi.mock("./api/index.js", () => ({ api: { getRooms: fixtures.getRooms, updateRoom: fixtures.updateRoom } }));
vi.mock("./dev/scenarios.js", async () => {
  const { initialChatState } = await import("./state/chatReducer.js");
  return { getScenarioInitialState: () => ({ scenarioName: "room-edit", state: {
    ...initialChatState, bootstrapped: true, bots: fixtures.bots, rooms: [fixtures.room], activeRoomId: "r",
  } }) };
});
vi.mock("./auth/AuthContext.js", () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => ({ profile: null }),
}));
vi.mock("./components/BotSidebar.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./components/BotSidebar.js")>(),
  BotSidebar: ({ onEditRoom, onCreateRoom }: {
  onEditRoom: (room: RoomView) => void; onCreateRoom: () => void;
}) => <><button onClick={() => onEditRoom(fixtures.room)}>侧栏编辑</button><button onClick={onCreateRoom}>新建</button></> }));
vi.mock("./components/RoomArea.js", () => ({ RoomArea: ({ onEditRoom }: { onEditRoom: () => void }) => <button onClick={onEditRoom}>页头编辑</button> }));
vi.mock("./ui/Modal.js", () => ({ Modal: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => <div>{children}{footer}</div> }));

import { App } from "./App.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const config: RoomConfigView = { ...fixtures.room, avatar: null, topic: "现有规则", createdAt: 1, updatedAt: 1 };
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  await import("./components/RoomModal.js");
  fixtures.getRooms.mockReset();
  fixtures.updateRoom.mockReset().mockResolvedValue({ ...config, topic: "" });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  window.history.replaceState(null, "", "/rooms/r?scenario=room-edit");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function click(text: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((node) => node.textContent === text);
  expect(button, text).toBeDefined();
  await act(async () => button!.click());
}

it.each(["侧栏编辑", "页头编辑"])("loads room rules before editing from %s and sends an explicit clear", async (entrypoint) => {
  let resolve!: (value: { rooms: RoomConfigView[] }) => void;
  fixtures.getRooms.mockImplementation(() => new Promise((done) => { resolve = done; }));
  await click(entrypoint);
  expect(container.querySelector("textarea")).toBeNull();
  expect(fixtures.getRooms).toHaveBeenCalledTimes(1);
  await act(async () => resolve({ rooms: [config] }));
  const topic = container.querySelector("textarea")!;
  expect(topic.value).toBe("现有规则");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(topic, "");
    topic.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("保存修改");
  expect(fixtures.updateRoom).toHaveBeenCalledWith("r", expect.objectContaining({ topic: "" }));
});

it("keeps the editor closed and reports a failed configuration load", async () => {
  fixtures.getRooms.mockRejectedValue(new Error("读取群聊失败"));
  await click("页头编辑");
  expect(container.querySelector("textarea")).toBeNull();
  expect(container.textContent).toContain("读取群聊失败");
  expect(fixtures.updateRoom).not.toHaveBeenCalled();
});

it("ignores a delayed edit load after opening the create dialog", async () => {
  let resolve!: (value: { rooms: RoomConfigView[] }) => void;
  fixtures.getRooms.mockImplementation(() => new Promise((done) => { resolve = done; }));
  await click("页头编辑");
  await click("新建");
  await act(async () => resolve({ rooms: [config] }));
  expect(container.querySelector("textarea")?.value).toBe("");
  expect([...container.querySelectorAll("button")].some((node) => node.textContent === "创建群聊")).toBe(true);
});
