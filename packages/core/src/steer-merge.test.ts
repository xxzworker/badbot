import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ContextUsageView } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachBotSession, STEER_MERGE_MS, type PiSessionLike } from "./session-runtime.js";
import { messageIdentityOf } from "./message-identity.js";
import { applyTimeStamp, STEER_PREFIX } from "./steer.js";

/** Enough of pi's AgentSession to drive the steer merge window. */
class FakePi implements PiSessionLike {
  streaming = true;
  readonly prompts: string[] = [];
  readonly steers: string[] = [];
  readonly followUps: string[] = [];
  readonly sessionManager = {
    appendCustomEntry: (): string => "entry-1",
  };
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();

  emit(event: AgentSessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  get isStreaming(): boolean {
    return this.streaming;
  }

  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
  }

  async steer(text: string): Promise<unknown> {
    this.steers.push(text);
    return "queued";
  }

  async followUp(text: string): Promise<unknown> {
    this.followUps.push(text);
    return "queued";
  }

  async abort(): Promise<void> {
    this.streaming = false;
  }

  async compact(): Promise<unknown> {
    return undefined;
  }

  getContextUsage(): ContextUsageView | undefined {
    return undefined;
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.listeners.clear();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("steer merge window", () => {
  it("keeps every client ID when identical steers share one transcript entry", async () => {
    vi.useFakeTimers();
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const first = session.steer("同一句", undefined, undefined, "c1");
    const second = session.steer("同一句", undefined, undefined, "c2");
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await Promise.all([first, second]);
    const message = { role: "user" as const, content: pi.steers[0]!, timestamp: 1 };
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    expect(messageIdentityOf(message)).toMatchObject({ clientId: "c1", clientIds: ["c1", "c2"] });
    await session.dispose();
  });

  it("cancels a pending steer batch when the owner stops before the merge window ends", async () => {
    vi.useFakeTimers();
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const first = session.steer("改用 JWT").catch((error: unknown) => error);
    const second = session.steer("还要测试").catch((error: unknown) => error);
    await session.abort();
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    expect(pi.prompts).toEqual([]);
    expect(pi.steers).toEqual([]);
    expect(await first).toMatchObject({ name: "AbortError" });
    expect(await second).toMatchObject({ name: "AbortError" });
    await session.dispose();
  });

  it("folds three messages inside one window into a single steer, in order", async () => {
    vi.useFakeTimers();
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });

    const first = session.steer("等一下");
    await vi.advanceTimersByTimeAsync(400);
    const second = session.steer("改用 JWT");
    await vi.advanceTimersByTimeAsync(400);
    const third = session.steer("再补上测试");
    await vi.advanceTimersByTimeAsync(400);
    // 1200ms in: still inside the window that opened with the first message.
    expect(pi.steers).toEqual([]);

    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS - 800);
    await Promise.all([first, second, third]);

    expect(pi.steers).toEqual([`${STEER_PREFIX}${applyTimeStamp("等一下\n改用 JWT\n再补上测试", 1, "用户私聊")}`]);
    expect(pi.prompts).toEqual([]);
    // The batch is gone: a later tick must not inject the same text again.
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS * 2);
    expect(pi.steers).toHaveLength(1);
    await session.dispose();
  });

  it("starts a second window when the fourth message misses the first one", async () => {
    vi.useFakeTimers();
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });

    const first = session.steer("第一句");
    await vi.advanceTimersByTimeAsync(400);
    const second = session.steer("第二句");
    await vi.advanceTimersByTimeAsync(400);
    const third = session.steer("第三句");
    // Flush the first window, then type once more.
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS - 800);
    await Promise.all([first, second, third]);
    const fourth = session.steer("窗口外的一句");
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await fourth;

    expect(pi.steers).toEqual([
      `${STEER_PREFIX}${applyTimeStamp("第一句\n第二句\n第三句", 1, "用户私聊")}`,
      `${STEER_PREFIX}${applyTimeStamp("窗口外的一句", 1, "用户私聊")}`,
    ]);
    await session.dispose();
  });
});
