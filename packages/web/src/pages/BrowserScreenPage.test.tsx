// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type RFB from "@novnc/novnc";
import type { BrowserScreenView } from "@pibot/protocol";

const status: { view: BrowserScreenView } = { view: { available: true } };
const screenRequest = vi.hoisted(() => vi.fn<() => Promise<BrowserScreenView>>());
vi.mock("../api/index.js", () => ({
  api: { request: screenRequest },
}));

import { BrowserScreenPage, keysymOf } from "./BrowserScreenPage.js";
import { ScreenStrip } from "../components/ScreenStrip.js";
import { HandoverCard } from "../components/HandoverCard.js";
import type { SubagentItem } from "../types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Records each noVNC client the page makes. */
const clients: Array<{ url: string; viewOnly: boolean; keys: number[]; disconnected: boolean; disconnectCalls: number; instance: FakeRfb }> = [];
class FakeRfb extends EventTarget {
  viewOnly = false;
  scaleViewport = false;
  clipViewport = false;
  resizeSession = false;
  focusOnClick = true;
  background = "";
  qualityLevel = 6;
  compressionLevel = 2;
  private readonly record: { url: string; viewOnly: boolean; keys: number[]; disconnected: boolean; disconnectCalls: number; instance: FakeRfb };
  constructor(_target: HTMLElement, url: string) {
    super();
    this.record = { url, viewOnly: false, keys: [], disconnected: false, disconnectCalls: 0, instance: this };
    clients.push(this.record);
    queueMicrotask(() => {
      this.record.viewOnly = this.viewOnly;
      this.dispatchEvent(new Event("connect"));
    });
  }
  disconnect(): void {
    this.record.disconnected = true;
    this.record.disconnectCalls += 1;
  }
  focus(): void {}
  sendKey(keysym: number): void {
    this.record.keys.push(keysym);
  }
  toDataURL(): string {
    return `data:image/jpeg;base64,frame${String(clients.indexOf(this.record))}`;
  }
}
const loadRfb = async (): Promise<typeof RFB> => FakeRfb as unknown as typeof RFB;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  screenRequest.mockReset().mockImplementation(async () => status.view);
  clients.length = 0;
  status.view = { available: true };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};
const button = (label: string): HTMLButtonElement | undefined =>
  Array.from(container.querySelectorAll("button")).find((element) => element.textContent === label);

describe("BrowserScreenPage", () => {
  it("takes with browser.take, refetches the owner hold, and returns it without a cancel button", async () => {
    const request = vi.fn(async (req: { type: string; handoverId?: string; decision?: string }) => {
      status.view = req.type === "browser.take" ? { available: true, handover: { handoverId: "owner", instruction: "" } } : { available: true };
    });
    await act(async () => root.render(<BrowserScreenPage handover={undefined} onTake={() => request({ type: "browser.take" })} onRespond={(handoverId, decision) => request({ type: "browser.handover.respond", handoverId, decision })} onBack={vi.fn()} loadRfb={loadRfb} />));
    await settle();
    expect(clients).toHaveLength(1);
    await act(async () => button("我来")?.click());
    await settle();
    expect(request).toHaveBeenCalledWith({ type: "browser.take" });
    expect(screenRequest).toHaveBeenCalledTimes(2);
    expect(clients).toHaveLength(2);
    expect(container.textContent).toContain("你在操作浏览器，用完点交还");
    expect(button("交还")).toBeDefined();
    expect(button("不弄了")).toBeUndefined();
    expect(button("弄好了，交还")).toBeUndefined();
    const input = container.querySelector<HTMLInputElement>('[aria-label="输入到网页"]');
    expect(input).not.toBeNull();
    expect(input?.placeholder).toBe("打字后点输入");
    expect(clients.at(-1)?.viewOnly).toBe(false);
    await act(async () => button("交还")?.click());
    await settle();
    expect(request).toHaveBeenLastCalledWith({ type: "browser.handover.respond", handoverId: "owner", decision: "returned" });
    expect(clients).toHaveLength(3);
    expect(button("我来")).toBeDefined();
    expect(clients.at(-1)?.viewOnly).toBe(true);
  });

  it("shows an idle hint and non-helper status when no browser activity is running", async () => {
    await act(async () => root.render(<BrowserScreenPage handover={undefined} onRespond={vi.fn()} onBack={vi.fn()} loadRfb={loadRfb} />));
    await settle();
    expect(container.querySelector(".browser-screen-status")?.textContent).toBe("只能看：浏览器目前空闲");
    expect(container.querySelector(".browser-screen-idle")?.textContent).toBe("浏览器还没有打开页面");

    status.view = {
      available: true,
      activity: { id: "r1", botId: "b", role: "browser", state: "step", at: 1 },
    };
    await act(async () => root.render(<BrowserScreenPage handover={undefined} handoverRevision={1} onRespond={vi.fn()} onBack={vi.fn()} loadRfb={loadRfb} />));
    await settle();
    expect(container.querySelector(".browser-screen-status")?.textContent).toBe("只能看：助手正在用浏览器");
    expect(container.querySelector(".browser-screen-idle")).toBeNull();

    status.view = {
      available: true,
      handover: { handoverId: "owner", instruction: "" },
      activity: { id: "r1", botId: "b", role: "browser", state: "step", at: 1 },
    };
    await act(async () => root.render(<BrowserScreenPage handover={undefined} handoverRevision={2} onRespond={vi.fn()} onBack={vi.fn()} loadRfb={loadRfb} />));
    await settle();
    expect(container.querySelector(".browser-screen-status")?.textContent).toBe("你在操作浏览器，交还后助手接着做");
  });

  it("reconnects once per mode change and never calls disconnect on an already-disconnected RFB", async () => {
    const request = vi.fn(async (req: { type: string; handoverId?: string; decision?: string }) => {
      status.view = req.type === "browser.take" ? { available: true, handover: { handoverId: "owner", instruction: "" } } : { available: true };
    });
    const render = async (handoverRevision: number) => {
      await act(async () => root.render(
        <BrowserScreenPage
          handover={undefined}
          handoverRevision={handoverRevision}
          onTake={() => request({ type: "browser.take" })}
          onRespond={(handoverId, decision) => request({ type: "browser.handover.respond", handoverId, decision })}
          onBack={vi.fn()}
          loadRfb={loadRfb}
        />,
      ));
      await settle();
    };
    await render(0);
    expect(clients).toHaveLength(1);

    await act(async () => button("我来")?.click());
    await settle();
    expect(clients).toHaveLength(2);
    expect(clients[0]?.disconnectCalls).toBe(1);

    // Server closes the control bridge (4000) and broadcasts resolution when handing back.
    act(() => {
      clients[1]?.instance.dispatchEvent(new Event("disconnect"));
    });
    await act(async () => button("交还")?.click());
    await render(1);
    expect(clients[1]?.disconnectCalls).toBe(0);
    expect(clients).toHaveLength(3);
    expect(clients[2]?.viewOnly).toBe(true);
  });

  it("returns an owner hold before navigating back, and stays on a failed return", async () => {
    status.view = { available: true, handover: { handoverId: "owner", instruction: "" } };
    const onBack = vi.fn();
    const onRespond = vi.fn<() => Promise<void>>(async () => { throw new Error("offline"); });
    await act(async () => root.render(<BrowserScreenPage handover={undefined} onRespond={onRespond} onBack={onBack} loadRfb={loadRfb} />));
    await act(async () => button("返回")?.click());
    expect(onRespond).toHaveBeenCalledWith("owner", "returned");
    expect(onBack).not.toHaveBeenCalled();
    onRespond.mockImplementation(async () => {});
    await act(async () => button("返回")?.click());
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("recovers a waiting handover from the HTTP snapshot after reload", async () => {
    const onRespond = vi.fn();
    status.view = { available: true, handover: { handoverId: "saved", botId: "b", instruction: "输入验证码" } };
    await act(async () => root.render(<BrowserScreenPage handover={undefined} onRespond={onRespond} onBack={vi.fn()} loadRfb={loadRfb} />));
    await settle();
    expect(clients.at(-1)?.viewOnly).toBe(false);
    expect(container.textContent).toContain("要你做：输入验证码");
    expect(container.querySelector('[aria-label="输入到网页"]')).not.toBeNull();
    expect(button("不弄了")).toBeDefined();
    expect(button("弄好了，交还")).toBeDefined();
    await act(async () => button("弄好了，交还")?.click());
    expect(onRespond).toHaveBeenCalledWith("saved", "returned");
  });

  it("drops snapshot controls when a resolution arrives without a live request in this tab", async () => {
    status.view = { available: true, handover: { handoverId: "saved", botId: "b", instruction: "输入验证码" } };
    const render = async (handoverRevision: number) => {
      const props = { handover: undefined, handoverRevision, onRespond: vi.fn(), onBack: vi.fn(), loadRfb };
      await act(async () => root.render(<BrowserScreenPage {...props} />));
      await settle();
    };
    await render(0);
    expect(button("弄好了，交还")).toBeDefined();
    status.view = { available: true };
    await render(1);
    expect(button("弄好了，交还")).toBeUndefined();
    expect(clients.at(-1)?.viewOnly).toBe(true);
  });

  it("ignores an older HTTP handover response after a newer live resolution", async () => {
    let resolve!: (view: BrowserScreenView) => void;
    screenRequest.mockImplementationOnce(() => new Promise<BrowserScreenView>((done) => { resolve = done; }));
    const render = async (handoverRevision: number) => {
      const props = { handover: undefined, handoverRevision, onRespond: vi.fn(), onBack: vi.fn(), loadRfb };
      await act(async () => root.render(<BrowserScreenPage {...props} />));
      await settle();
    };
    await render(0);
    await render(1);
    await act(async () => resolve({ available: true, handover: { handoverId: "old", botId: "b", instruction: "旧请求" } }));
    await settle();
    expect(button("弄好了，交还")).toBeUndefined();
    expect(clients.at(-1)?.viewOnly).toBe(true);
  });

  it("shows a retry when the screen client fails to load", async () => {
    const loader = vi.fn<() => Promise<typeof RFB>>().mockRejectedValueOnce(new Error("chunk unavailable")).mockImplementation(loadRfb);
    await act(async () => {
      root.render(<BrowserScreenPage handover={undefined} onRespond={vi.fn()} onBack={vi.fn()} loadRfb={loader} />);
    });
    await settle();
    expect(container.textContent).toContain("浏览器画面连接失败");
    expect(button("重试")).toBeDefined();
    await act(async () => button("重试")?.click());
    await settle();
    expect(clients).toHaveLength(1);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("watches without input until a hand-over opens, then takes input and hands back", async () => {
    const onRespond = vi.fn(async () => {});
    const render = (handover?: { handoverId: string; botId: string; instruction: string }) =>
      act(() => {
        root.render(<BrowserScreenPage handover={handover} onRespond={onRespond} onBack={vi.fn()} loadRfb={loadRfb} />);
      });
    render();
    await settle();
    expect(clients).toHaveLength(1);
    expect(clients[0]?.url).toMatch(/^ws:\/\/[^/]+\/api\/v1\/browser\/screen\/vnc$/);
    expect(clients[0]?.viewOnly).toBe(true);
    expect(container.textContent).toContain("只能看");
    expect(container.querySelector('[aria-label="输入到网页"]')).toBeNull();

    const handover = { handoverId: "h1", botId: "b", instruction: "登录 GitHub" };
    status.view = { available: true, handover };
    render(handover);
    await settle();
    expect(clients[0]?.disconnected).toBe(true);
    expect(clients.at(-1)?.viewOnly).toBe(false);
    expect(container.textContent).toContain("要你做：登录 GitHub");

    const input = container.querySelector<HTMLInputElement>('[aria-label="输入到网页"]');
    expect(input).not.toBeNull();
    act(() => {
      if (input === null) return;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "a1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => button("输入")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => button("回车")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(clients.at(-1)?.keys).toEqual([0x61, 0x31, 0xff0d]);

    await act(async () => button("弄好了，交还")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onRespond).toHaveBeenCalledWith("h1", "returned");
  });

  it("restores the handover controls after a failed response", async () => {
    let reject = (_error: Error): void => {};
    const response = new Promise<void>((_resolve, rejectResponse) => { reject = rejectResponse; });
    const onRespond = vi.fn(() => response);
    status.view = { available: true, handover: { handoverId: "h", botId: "b", instruction: "登录" } };
    await act(async () => {
      root.render(<BrowserScreenPage handover={{ handoverId: "h", botId: "b", instruction: "登录" }} onRespond={onRespond} onBack={() => {}} loadRfb={loadRfb} />);
    });
    act(() => button("弄好了，交还")?.click());
    expect(button("弄好了，交还")?.disabled).toBe(true);
    expect(button("不弄了")?.disabled).toBe(true);
    expect(container.textContent).toContain("正在提交…");
    await act(async () => { reject(new Error("offline")); });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("提交失败，请重试");
    expect(button("弄好了，交还")?.disabled).toBe(false);
    onRespond.mockImplementation(async () => {});
    await act(async () => button("弄好了，交还")?.click());
    expect(onRespond).toHaveBeenCalledTimes(2);
  });

  it("does not apply an old acknowledgement to a new handover", async () => {
    let resolve = (): void => {};
    const onRespond = () => new Promise<void>((resolveResponse) => { resolve = resolveResponse; });
    const render = (id: string) => act(async () => {
      status.view = { available: true, handover: { handoverId: id, botId: "b", instruction: "登录" } };
      root.render(<BrowserScreenPage handover={{ handoverId: id, botId: "b", instruction: "登录" }} onRespond={onRespond} onBack={() => {}} loadRfb={loadRfb} />);
    });
    await render("old");
    act(() => button("弄好了，交还")?.click());
    await render("new");
    expect(button("弄好了，交还")?.disabled).toBe(false);
    await render("old");
    expect(button("弄好了，交还")?.disabled).toBe(false);
    await act(async () => { resolve(); });
    expect(button("弄好了，交还")?.disabled).toBe(false);
  });

  it("says why there is no screen instead of connecting", async () => {
    status.view = { available: false, reason: "浏览器画面只在 Linux 服务器上可用" };
    act(() => {
      root.render(<BrowserScreenPage handover={undefined} onRespond={vi.fn()} onBack={vi.fn()} loadRfb={loadRfb} />);
    });
    await settle();
    expect(container.textContent).toContain("现在看不到浏览器画面");
    expect(container.textContent).toContain("浏览器画面只在 Linux 服务器上可用");
    expect(clients).toHaveLength(0);
  });

  it("types any character as an X keysym", () => {
    expect(keysymOf("a")).toBe(0x61);
    expect(keysymOf("é")).toBe(0xe9);
    expect(keysymOf("中")).toBe(0x01004e2d);
  });
});

describe("HandoverCard", () => {
  it("opens the screen and answers once", async () => {
    const onOpen = vi.fn();
    const onRespond = vi.fn(async () => {});
    act(() => {
      root.render(<HandoverCard item={{ handoverId: "h1", botId: "b", instruction: "输入短信验证码" }} onOpen={onOpen} onRespond={onRespond} />);
    });
    expect(container.textContent).toContain("输入短信验证码");
    act(() => button("打开浏览器")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await act(async () => button("弄好了")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => button("不弄了")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onRespond.mock.calls).toEqual([["h1", "returned"]]);
  });
});

describe("ScreenStrip", () => {
  const handover = (instruction: string) => ({ handoverId: "h1", botId: "b", instruction });
  const streamed = { id: "browser", name: "浏览器", stream: "/browser/screen/vnc" };
  const run = (fields: Partial<SubagentItem> = {}): SubagentItem => ({ id: "r1", botId: "b", role: "browser", state: "step", at: 1, steps: 0, screen: streamed, ...fields });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const render = async (props: { botId: string; instruction?: string; run?: SubagentItem; onOpenBrowser?: () => void; onTakeBrowser?: () => Promise<void> }) => {
    const item = props.instruction === undefined ? undefined : handover(props.instruction);
    await act(async () => root.render(
      <ScreenStrip botId={props.botId} handover={item} run={props.run} onOpenBrowser={props.onOpenBrowser ?? vi.fn()} onTakeBrowser={props.onTakeBrowser} loadRfb={loadRfb} />,
    ));
    await settle();
  };
  const still = (): string | undefined => container.querySelector<HTMLImageElement>(".screen-strip-still")?.getAttribute("src") ?? undefined;
  const tag = (): string | undefined => container.querySelector(".screen-strip-tag")?.textContent ?? undefined;

  it("takes a live browser through its callback and opens the screen after acknowledgement", async () => {
    const onOpenBrowser = vi.fn();
    const onTakeBrowser = vi.fn(async () => { expect(onOpenBrowser).not.toHaveBeenCalled(); });
    await render({ botId: "strip-take", run: run(), onTakeBrowser, onOpenBrowser });
    await act(async () => button("我来")?.click());
    expect(onTakeBrowser).toHaveBeenCalledOnce();
    expect(onOpenBrowser).toHaveBeenCalledOnce();
    expect(clients).toHaveLength(1);
    expect(clients[0]?.url).toMatch(/\?view=1$/);
    await render({ botId: "strip-take", run: run(), instruction: "登录", onTakeBrowser });
    expect(button("我来")).toBeUndefined();
  });

  it("shows nothing until a helper works on a screen or waits on the owner", async () => {
    await render({ botId: "strip-idle" });
    expect(container.innerHTML).toBe("");
    // A browser with no stream (not a Linux screen) shows its first frame, and never tries to connect.
    await render({ botId: "strip-idle", run: run({ screen: { id: "browser", name: "浏览器" } }) });
    expect(container.innerHTML).toBe("");
    expect(clients).toHaveLength(0);
  });

  it("shows the frame of each step where the screen does not stream, and goes when the helper is done", async () => {
    const frames = { id: "browser", name: "浏览器" };
    await render({ botId: "strip-frames", run: run({ step: "打开 shop.example.com", steps: 1, screen: { ...frames, frame: 3 } }) });
    expect(clients).toHaveLength(0);
    expect(still()).toBe("/api/v1/subagents/r1/screen?v=3");
    expect(container.textContent).toContain("第 1 步：打开 shop.example.com");
    await render({ botId: "strip-frames", run: run({ step: "打开 shop.example.com", steps: 1, screen: { ...frames, frame: 4 } }) });
    expect(still()).toBe("/api/v1/subagents/r1/screen?v=4");
    // The reply carries the last screen; the strip would only repeat it.
    await render({ botId: "strip-frames" });
    expect(container.innerHTML).toBe("");
    // The next run shows only its own pictures.
    await render({ botId: "strip-frames", run: run({ id: "r2", state: "started", screen: frames }) });
    expect(container.innerHTML).toBe("");
  });

  it("names a computer's desktop and enlarges its frames in place, on a phone too", async () => {
    const onOpenBrowser = vi.fn();
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    await render({ botId: "strip-desktop", onOpenBrowser, run: run({ role: "desktop", state: "screen", screen: { id: "host:a", name: "办公室 Mac", frame: 1 } }) });
    expect(container.querySelector("section")?.getAttribute("aria-label")).toBe("办公室 Mac画面");
    expect(container.textContent).toContain("开始操作办公室 Mac");
    await act(async () => button("放大")?.click());
    expect(onOpenBrowser).not.toHaveBeenCalled();
    expect(container.querySelector(".screen-strip")?.classList.contains("is-expanded")).toBe(true);
  });

  it("streams view-only while a hand-over is open, and goes when it closes", async () => {
    await render({ botId: "strip-live", instruction: "登录 GitHub" });
    expect(clients).toHaveLength(1);
    expect(clients[0]?.url).toMatch(/\/browser\/screen\/vnc\?view=1$/);
    expect(clients[0]?.viewOnly).toBe(true);
    expect(container.textContent).toContain("等你操作：登录 GitHub");
    // No notice from the server, no tag: the strip does not read the instruction for one.
    expect(tag()).toBeUndefined();
    expect(container.querySelector("input")).toBeNull();

    await render({ botId: "strip-live" });
    expect(clients[0]?.disconnected).toBe(true);
    expect(clients).toHaveLength(1);
    expect(container.innerHTML).toBe("");
  });

  it("streams while a browser helper runs, with its step and the server's notice", async () => {
    await render({ botId: "strip-run", run: run({ state: "started" }) });
    expect(clients).toHaveLength(1);
    expect(container.textContent).toContain("开始操作浏览器");
    await render({ botId: "strip-run", run: run({ step: "打开 shop.example.com", steps: 2, notice: "付款页" }) });
    // A new step is not a new connection.
    expect(clients).toHaveLength(1);
    expect(container.textContent).toContain("第 2 步：打开 shop.example.com");
    expect(tag()).toBe("付款页");
    // A hand-over in the middle of the run speaks over the step, the notice stays.
    await render({ botId: "strip-run", instruction: "输入短信验证码", run: run({ step: "读页面", steps: 3, notice: "登录页" }) });
    expect(container.textContent).toContain("等你操作：输入短信验证码");
    expect(tag()).toBe("登录页");
    expect(clients).toHaveLength(1);

    await render({ botId: "strip-run" });
    expect(clients[0]?.disconnected).toBe(true);
    expect(container.innerHTML).toBe("");
  });

  it("pauses while the tab is hidden, and resumes after", async () => {
    await render({ botId: "strip-pause", run: run({ step: "读页面", steps: 1 }) });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(clients[0]?.disconnected).toBe(true);
    expect(still()).toBe("data:image/jpeg;base64,frame0");
    hidden.mockReturnValue(false);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(clients).toHaveLength(2);
    expect(clients[1]?.disconnected).toBe(false);
    hidden.mockRestore();
  });

  it("enlarges in place on a wide screen and opens the screen page on a phone", async () => {
    const onOpenBrowser = vi.fn();
    const phone = { matches: false };
    vi.stubGlobal("matchMedia", () => phone);
    await render({ botId: "strip-size", instruction: "确认付款", onOpenBrowser });
    await act(async () => button("放大")?.click());
    expect(container.querySelector(".screen-strip")?.classList.contains("is-expanded")).toBe(true);
    await act(async () => button("缩小")?.click());
    phone.matches = true;
    await act(async () => button("放大")?.click());
    expect(onOpenBrowser).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".screen-strip")?.classList.contains("is-expanded")).toBe(false);
  });

  it("does not call disconnect on an already-disconnected RFB when unmounting", async () => {
    await render({ botId: "strip-closed", run: run({ state: "started" }) });
    expect(clients).toHaveLength(1);
    act(() => {
      clients[0]?.instance.dispatchEvent(new Event("disconnect"));
    });
    await render({ botId: "strip-closed" });
    expect(clients[0]?.disconnectCalls).toBe(0);
  });
});
