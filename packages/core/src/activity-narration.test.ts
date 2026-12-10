import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { BotActivity } from "@pibot/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanNarration, createActivityTracker, type ThinkingSummarizer } from "./activity.js";

function delta(type: "thinking_delta" | "text_delta", text: string): AgentSessionEvent {
  return {
    type: "message_update",
    message: { role: "assistant", content: [], timestamp: 1 },
    assistantMessageEvent: { type, contentIndex: 0, delta: text, partial: {} },
  } as unknown as AgentSessionEvent;
}

function setup(summarize: ThinkingSummarizer) {
  const updates: BotActivity[] = [];
  const tracker = createActivityTracker(Date.now, { summarize, onUpdate: (next) => updates.push(next) });
  return { tracker, updates };
}

describe("thinking narration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("labels a long thinking phase after 3s, then at most every 6s with new reasoning", async () => {
    const seen: string[] = [];
    let n = 0;
    const { tracker, updates } = setup(async (reasoning) => {
      seen.push(reasoning);
      n += 1;
      return n === 1 ? "正在确认手动触发机制" : "正在核对配置文件";
    });
    tracker.onPiEvent({ type: "agent_start" });
    tracker.onPiEvent(delta("thinking_delta", "x".repeat(2_000)));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(seen).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(["x".repeat(1_500)]);
    expect(updates).toEqual([{ kind: "thinking", label: "正在确认手动触发机制", since: 0 }]);
    expect(tracker.current()?.label).toBe("正在确认手动触发机制");

    // No new reasoning: no new request.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen).toHaveLength(1);
    tracker.onPiEvent(delta("thinking_delta", "y"));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(2);
    expect(updates.at(-1)?.label).toBe("正在核对配置文件");
  });

  it("drops a result that arrives after the phase ended", async () => {
    let resolve: (value: string) => void = () => undefined;
    let aborted = false;
    const { tracker, updates } = setup(
      (_reasoning, signal) =>
        new Promise((res) => {
          resolve = res;
          signal.addEventListener("abort", () => (aborted = true));
        }),
    );
    tracker.onPiEvent({ type: "agent_start" });
    tracker.onPiEvent(delta("thinking_delta", "plan"));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(tracker.onPiEvent(delta("text_delta", "好"))).toMatchObject({ kind: "replying" });
    expect(aborted).toBe(true);
    resolve("正在确认手动触发机制");
    await vi.advanceTimersByTimeAsync(0);
    expect(updates).toEqual([]);
    expect(tracker.current()?.kind).toBe("replying");
  });

  it("keeps 思考中 without reasoning text, on failures and on unusable phrases", async () => {
    const summarize = vi.fn<ThinkingSummarizer>();
    summarize.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("Let me think");
    const { tracker, updates } = setup(summarize);
    tracker.onPiEvent({ type: "agent_start" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(summarize).not.toHaveBeenCalled();
    tracker.onPiEvent(delta("thinking_delta", "a"));
    await vi.advanceTimersByTimeAsync(0);
    tracker.onPiEvent(delta("thinking_delta", "b"));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(updates).toEqual([]);
    expect(tracker.current()?.label).toBe("思考中");
  });

  it("stops the timer when the turn settles", async () => {
    const summarize = vi.fn<ThinkingSummarizer>().mockResolvedValue("正在想");
    const { tracker } = setup(summarize);
    tracker.onPiEvent({ type: "agent_start" });
    tracker.onPiEvent(delta("thinking_delta", "a"));
    tracker.onPiEvent({ type: "agent_settled", aborted: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(summarize).not.toHaveBeenCalled();
  });
});

describe("cleanNarration", () => {
  it("keeps short 正在 phrases and strips punctuation", () => {
    expect(cleanNarration(" 「正在确认手动触发机制」。\n多余")).toBe("正在确认手动触发机制");
    expect(cleanNarration("正在")).toBeUndefined();
    expect(cleanNarration("我在想")).toBeUndefined();
    expect(cleanNarration("正在确认这个非常长的手动触发机制")).toBeUndefined();
    expect(cleanNarration(undefined)).toBeUndefined();
  });

  it("drops phrases the status line cannot show, so it never sticks on a rejected label", () => {
    // The web keeps only 「正在」 + Han/letters (presence.ts); kana or a long tail stays 思考中.
    expect(cleanNarration("正在テスト")).toBeUndefined();
    expect(cleanNarration("正在核对配置文件的最后一部分内容")).toBeUndefined();
    expect(cleanNarration("正在核对 config 文件")).toBe("正在核对config文件");
  });
});
