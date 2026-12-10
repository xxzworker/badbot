import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it, vi } from "vitest";
import { runInBackgroundRoom } from "../rooms/turn-context.js";
import {
  createBrowserHandoverGate,
  createHandOverBrowserTool,
  HANDOVER_BUSY_ERROR,
  HANDOVER_CANCELLED_TEXT,
  HANDOVER_IN_ROOM_ERROR,
  HANDOVER_RETURNED_TEXT,
  HANDOVER_TIMEOUT_ERROR,
} from "./hand-over-browser.js";

function harness(timeoutMs?: number) {
  const events: ServerEvent[] = [];
  const gate = createBrowserHandoverGate({ onEvent: (event) => events.push(event), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  const tool = createHandOverBrowserTool({ botId: "b", gate });
  const run = (id: string, instruction: string, signal?: AbortSignal) =>
    tool.execute(id, { instruction }, signal, undefined, {} as never).then((result) => result.content[0]);
  return { events, gate, run };
}

const waitFor = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};

describe("hand_over_browser", () => {
  it("takes an owner hold without a bot or card, and emits resolution on return", async () => {
    const { gate, events } = harness();
    gate.take();
    const hold = gate.current();
    expect(hold).toEqual({ handoverId: expect.any(String), instruction: "" });
    expect(events).toEqual([]);
    gate.take();
    expect(gate.current()).toEqual(hold);
    expect(gate.resolve(hold!.handoverId, "returned")).toBe(true);
    expect(gate.current()).toBeUndefined();
    expect(gate.ownerTurns).toBe(1);
    expect(events).toEqual([{ type: "browser.handover.resolved", handoverId: hold!.handoverId, decision: "returned" }]);
  });

  it("leaves an existing helper handover unchanged when the owner takes", async () => {
    const { gate, events, run } = harness();
    const result = run("helper", "登录");
    const hold = gate.current();
    const before = [...events];
    gate.take();
    expect(gate.current()).toEqual(hold);
    expect(events).toEqual(before);
    gate.resolve("helper", "returned");
    await result;
    expect(gate.ownerTurns).toBe(0);
  });

  it("waits for return and rejects promptly on abort without releasing the owner", async () => {
    const { gate } = harness();
    gate.take();
    const controller = new AbortController();
    const aborted = expect(gate.waitForOwner(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await aborted;
    expect(gate.current()).toBeDefined();
    let done = false;
    const waiting = gate.waitForOwner().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    gate.resolve(gate.current()!.handoverId, "returned");
    await waiting;
    expect(done).toBe(true);
    await expect(gate.waitForOwner(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("returns an owner hold at the 30-minute limit", async () => {
    vi.useFakeTimers();
    try {
      const { gate, events } = harness();
      gate.take();
      await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
      expect(gate.current()).toBeDefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(gate.current()).toBeUndefined();
      expect(gate.ownerTurns).toBe(1);
      expect(events).toContainEqual({ type: "browser.handover.resolved", handoverId: expect.any(String), decision: "timeout" });
    } finally { vi.useRealTimers(); }
  });

  it("shows the step, waits for the owner, and goes on once the browser is handed back", async () => {
    const { events, gate, run } = harness();
    const result = run("h1", "  登录 GitHub ");
    await waitFor(() => gate.current() !== undefined);
    expect(gate.current()).toEqual({ handoverId: "h1", botId: "b", instruction: "登录 GitHub" });
    expect(events[0]).toEqual({ type: "browser.handover", handoverId: "h1", botId: "b", instruction: "登录 GitHub" });
    expect(gate.resolve("other", "returned")).toBe(false);
    expect(gate.resolve("h1", "returned")).toBe(true);
    expect(await result).toEqual({ type: "text", text: HANDOVER_RETURNED_TEXT });
    expect(gate.current()).toBeUndefined();
    expect(events).toContainEqual({ type: "browser.handover.resolved", handoverId: "h1", decision: "returned" });
    expect(events.at(-1)).toEqual({ type: "bot.activity", botId: "b", activity: null });
  });

  it("tells the helper to stop when the owner declines", async () => {
    const { gate, run } = harness();
    const result = run("h2", "输入短信验证码");
    await waitFor(() => gate.current() !== undefined);
    gate.resolve("h2", "cancelled");
    expect(await result).toEqual({ type: "text", text: HANDOVER_CANCELLED_TEXT });
  });

  it("opens one at a time, gives up after the timeout, and ends when the task is stopped", async () => {
    const { gate, run } = harness(40);
    const first = run("h3", "扫码登录");
    await waitFor(() => gate.current() !== undefined);
    await expect(run("h4", "再来一个")).rejects.toThrow(HANDOVER_BUSY_ERROR);
    await expect(first).rejects.toThrow(HANDOVER_TIMEOUT_ERROR);

    const controller = new AbortController();
    const stopped = run("h5", "登录", controller.signal);
    await waitFor(() => gate.current() !== undefined);
    controller.abort();
    await expect(stopped).rejects.toThrow();
    expect(gate.current()).toBeUndefined();

  });

  it("refuses in a group chat and keeps the instruction to one short line", async () => {
    const { events, run } = harness();
    await expect(runInBackgroundRoom("team", () => run("h7", "登录"))).rejects.toThrow(HANDOVER_IN_ROOM_ERROR);
    await expect(run("h8", "很长".repeat(50))).rejects.toThrow("不超过");
    expect(events).toEqual([]);
  });
});
