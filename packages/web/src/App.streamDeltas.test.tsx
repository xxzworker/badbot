// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerEvent } from "@pibot/protocol";
import type { ChatArea } from "./components/ChatArea.js";
import type { ChatAction, ChatMessage, ChatState } from "./types.js";

type ChatProps = React.ComponentProps<typeof ChatArea>;
const captured = vi.hoisted(() => ({
  props: undefined as ChatProps | undefined,
  listeners: new Set<(event: ServerEvent) => void>(),
  actions: [] as ChatAction[],
  state: undefined as ChatState | undefined,
}));
vi.mock("./components/ChatArea.js", () => ({ ChatArea: (props: ChatProps) => {
  captured.props = props;
  return null;
} }));
vi.mock("./components/BotSidebar.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./components/BotSidebar.js")>(),
  BotSidebar: () => null,
}));
vi.mock("./auth/AuthContext.js", () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => ({ profile: null }),
}));
vi.mock("./auth/AuthGate.js", () => ({ AuthGate: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("./state/chatReducer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./state/chatReducer.js")>();
  return {
    ...actual,
    chatReducer: (state: ChatState, action: ChatAction) => {
      captured.actions.push(action);
      captured.state = actual.chatReducer(state, action);
      return captured.state;
    },
  };
});
vi.mock("./state/bootstrapCache.js", async () => {
  const { initialChatState } = await import("./state/chatReducer.js");
  return {
    loadBootstrapSnapshot: () => ({ ...initialChatState, bootstrapped: true, activeBotId: "b",
      bots: [
        { id: "b", name: "管家", state: "idle", activeJobs: 0 },
        { id: "b2", name: "助手", state: "idle", activeJobs: 0 },
      ] }),
    saveBootstrapSnapshot: () => {},
  };
});
vi.mock("./connection/earlyClient.js", () => ({ takeWsClient: () => ({
  request: vi.fn(),
  onStatusChange: () => () => {},
  onEvent: (listener: (event: ServerEvent) => void) => {
    captured.listeners.add(listener);
    return () => { captured.listeners.delete(listener); };
  },
  getStatus: () => "disconnected",
  connect: () => {},
  disconnect: () => {},
}) }));
vi.mock("./api/index.js", () => ({ api: { getBots: async () => ({ bots: [] }), getRooms: async () => ({ rooms: [] }) } }));
import { App } from "./App.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let nextFrameId = 1;
let frames = new Map<number, FrameRequestCallback>();
let rawFrames: FrameRequestCallback[] = [];

beforeEach(async () => {
  localStorage.clear();
  window.history.replaceState(null, "", "/chat/b");
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  nextFrameId = 1;
  frames = new Map();
  rawFrames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    rawFrames.push(cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
  captured.props = undefined;
  captured.listeners.clear();
  captured.actions = [];
  captured.state = undefined;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<App />); });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function props(): ChatProps {
  if (!captured.props) throw new Error("chat was not rendered");
  return captured.props;
}
function message(id: string): ChatMessage | undefined {
  return props().messages.find((item) => item.id === id);
}
function emit(event: ServerEvent): void {
  act(() => {
    for (const listener of captured.listeners) listener(event);
  });
}
function flushFrames(): void {
  const callbacks = [...frames.values()];
  frames.clear();
  act(() => {
    for (const cb of callbacks) cb(0);
  });
}
const start = (id: string, createdAt = 1, botId = "b"): ServerEvent => ({
  type: "message.start",
  message: { id, botId, role: "assistant", text: "", createdAt },
});
const delta = (messageId: string, textDelta: string, thinking?: true, botId = "b"): ServerEvent => ({
  type: "message.delta",
  botId,
  messageId,
  textDelta,
  ...(thinking ? { thinking } : {}),
});

it("coalesces consecutive deltas for one message into a single frame update", () => {
  emit(start("m1"));
  emit(delta("m1", "你"));
  emit(delta("m1", "好"));
  emit(delta("m1", "呀"));
  expect(frames.size).toBe(1);
  expect(message("m1")?.text).toBe("");
  expect(captured.actions.some((a) => a.type === "message.delta")).toBe(false);

  flushFrames();
  expect(message("m1")?.text).toBe("你好呀");
  expect(captured.actions.filter((a) => a.type === "message.delta")).toHaveLength(1);
});

it("flushes buffered deltas synchronously before message.end without losing or repeating text", () => {
  emit(start("m1"));
  emit(delta("m1", "前半"));
  emit(delta("m1", "后半"));
  emit({
    type: "message.end",
    botId: "b",
    messageId: "m1",
    message: { id: "m1", botId: "b", role: "assistant", text: "前半后半", createdAt: 1 },
  });

  expect(frames.size).toBe(0);
  expect(message("m1")?.text).toBe("前半后半");
  expect(captured.actions.map((a) => a.type)).toEqual(["message.start", "message.delta", "message.end"]);
  expect(captured.actions[1]).toMatchObject({ type: "message.delta", textDelta: "前半后半" });

  for (const cb of rawFrames) act(() => cb(0));
  expect(captured.actions).toHaveLength(3);
  expect(message("m1")?.text).toBe("前半后半");
});

it("flushes text before switching to thinking deltas on the same message", () => {
  emit(start("m1"));
  emit(delta("m1", "正"));
  emit(delta("m1", "文"));
  emit(delta("m1", "思", true));
  emit(delta("m1", "考", true));

  expect(message("m1")?.text).toBe("正文");
  expect(message("m1")?.thinking).toBeUndefined();

  flushFrames();
  expect(message("m1")?.text).toBe("正文");
  expect(message("m1")?.thinking).toBe("思考");
});

it("flushes when interleaved deltas switch between messages", () => {
  emit(start("m1", 1, "b"));
  emit(start("m2", 2, "b2"));
  emit(delta("m1", "A1", undefined, "b"));
  emit(delta("m2", "B1", undefined, "b2"));
  emit(delta("m1", "A2", undefined, "b"));
  emit(delta("m2", "B2", undefined, "b2"));

  expect(message("m1")?.text).toBe("A1A2");
  expect(captured.state?.conversations["bot:b2"]?.messages.find((m) => m.id === "m2")?.text).toBe("B1");

  flushFrames();
  expect(message("m1")?.text).toBe("A1A2");
  expect(captured.state?.conversations["bot:b2"]?.messages.find((m) => m.id === "m2")?.text).toBe("B1B2");
});

it("cancels pending frames and stops dispatching after unmount", () => {
  emit(start("m1"));
  emit(delta("m1", "未完成"));
  expect(frames.size).toBe(1);
  expect(captured.actions.some((a) => a.type === "message.delta")).toBe(false);

  act(() => root.unmount());
  expect(frames.size).toBe(0);

  const actionsAtUnmount = captured.actions.length;
  for (const cb of rawFrames) act(() => cb(0));
  emit(delta("m1", "晚到"));
  expect(captured.actions).toHaveLength(actionsAtUnmount);
});
