// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientRequest, ResponseResult } from "@pibot/protocol";
import type { ChatArea } from "./components/ChatArea.js";
import type { ChatState } from "./types.js";

type ChatProps = React.ComponentProps<typeof ChatArea>;
const captured = vi.hoisted(() => ({
  props: undefined as ChatProps | undefined,
  request: vi.fn<(request: ClientRequest) => Promise<ResponseResult>>(),
  beforeConnect: undefined as ((props: ChatProps) => Promise<void>) | undefined,
  early: undefined as Promise<unknown> | undefined,
  save: vi.fn<(state: ChatState) => void>(),
}));
vi.mock("./components/ChatArea.js", () => ({ ChatArea: (props: ChatProps) => {
  captured.props = props;
  React.useLayoutEffect(() => {
    if (captured.beforeConnect) captured.early = captured.beforeConnect(props).catch((error: unknown) => error);
  }, []);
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
vi.mock("./state/bootstrapCache.js", async () => {
  const { initialChatState } = await import("./state/chatReducer.js");
  return {
    loadBootstrapSnapshot: () => ({ ...initialChatState, bootstrapped: true, activeBotId: "b",
      bots: [{ id: "b", name: "管家", state: "idle", activeJobs: 0 }] }),
    saveBootstrapSnapshot: (state: ChatState) => captured.save(state),
  };
});
vi.mock("./connection/earlyClient.js", () => ({ takeWsClient: () => ({
  request: captured.request,
  onStatusChange: () => () => {},
  onEvent: () => () => {},
  getStatus: () => "disconnected",
  connect: () => {},
  disconnect: () => {},
}) }));
vi.mock("./api/index.js", () => ({ api: { getBots: async () => ({ bots: [] }), getRooms: async () => ({ rooms: [] }) } }));
import { App } from "./App.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/chat/b");
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  captured.props = undefined;
  captured.beforeConnect = undefined;
  captured.early = undefined;
  captured.request.mockReset();
  captured.save.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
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
const responses = [
  { name: "question", invoke: (p: ChatProps) => p.onRespondAsk("a", "回答"), request: { type: "ask.respond", askId: "a", answer: "回答" } },
  { name: "typed answer", invoke: (p: ChatProps) => p.onAnswerAsk!("a", "回答"), request: { type: "ask.respond", askId: "a", answer: "回答" } },
  { name: "secret", invoke: (p: ChatProps) => p.onRespondSecret("s", "provided", " pass "), request: { type: "secret.respond", secretId: "s", decision: "provided", value: " pass " } },
  { name: "handover", invoke: (p: ChatProps) => p.onRespondHandover!("h", "returned"), request: { type: "browser.handover.respond", handoverId: "h", decision: "returned" } },
  { name: "approval", invoke: (p: ChatProps) => p.onRespondApproval("p", "allow"), request: { type: "approval.respond", approvalId: "p", decision: "allow" } },
];

it.each(responses)("propagates a $name rejection and acknowledges a successful retry", async ({ invoke, request, name }) => {
  let reject = (_error: Error): void => {};
  captured.request.mockImplementation(() => new Promise<ResponseResult>((_resolve, rejectResponse) => { reject = rejectResponse; }));
  await act(async () => { root.render(<App />); });
  let result: Promise<void> | undefined;
  act(() => { result = invoke(props()); });
  expect(result).toBeInstanceOf(Promise);
  expect(captured.request).toHaveBeenCalledWith(request);
  const failed = expect(result).rejects.toThrow("rejected");
  await act(async () => { reject(new Error("rejected")); await failed; });
  if (name === "typed answer") expect(props().messages.at(-1)?.delivery).toBe("failed");
  captured.request.mockResolvedValue({ type: "ack" });
  await act(async () => { await expect(invoke(props())).resolves.toBeUndefined(); });
  if (name === "typed answer") expect(props().messages.at(-1)?.delivery).toBe("delivered");
});

it.each(responses)("rejects a $name response when no client exists", async ({ invoke }) => {
  captured.beforeConnect = invoke;
  await act(async () => { root.render(<App />); });
  expect(await captured.early).toEqual(new Error("尚未连接到服务器"));
  expect(captured.request).not.toHaveBeenCalled();
});

it("keeps a message sent before the server answered for the next reload", async () => {
  // The page runs on the snapshot: the socket never opens, so the send waits.
  captured.request.mockImplementation(() => new Promise<ResponseResult>(() => {}));
  await act(async () => { root.render(<App />); });
  act(() => { props().onSend("还没发出去"); });
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  expect(captured.save.mock.calls.at(-1)?.[0].conversations["bot:b"]?.messages.at(-1)).toMatchObject({ text: "还没发出去", delivery: "sending" });
});
