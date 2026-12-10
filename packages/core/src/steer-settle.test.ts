import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ContextUsageView } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachBotSession, STEER_MERGE_MS, type PiSessionLike } from "./session-runtime.js";
import { applyTimeStamp } from "./steer.js";

/**
 * A fake pi that can be "settled but not returned": the stream is over (isStreaming false) while
 * prompt() is still pending, which is the state session-runtime sees between pi's agent_end and
 * its own finally block. A steer queued in that state can only go into pi's steering queue, the
 * way agent-loop.ts does it ("Check for steering messages at start"): it reaches the model at the
 * start of the *next* run, not now.
 */
class SettledPi implements PiSessionLike {
  streaming = false;
  readonly prompts: string[] = [];
  readonly steers: string[] = [];
  readonly queuedWhileIdle: string[] = [];
  readonly sessionManager = { appendCustomEntry: (): string => "entry-1" };
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  private release: () => void = () => undefined;

  get isStreaming(): boolean {
    return this.streaming;
  }

  async prompt(text: string): Promise<void> {
    // A steering message left behind by an earlier window is delivered first.
    this.steers.push(...this.queuedWhileIdle.splice(0));
    this.prompts.push(text);
    this.streaming = true;
    await new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }

  /** The agent_end side: the stream is gone, prompt() has not returned yet. */
  settle(): void {
    this.streaming = false;
  }

  /** Let prompt() return, the way pi does once the run is fully torn down. */
  finish(): void {
    this.release();
  }

  async steer(text: string): Promise<unknown> {
    if (this.streaming) this.steers.push(text);
    else this.queuedWhileIdle.push(text);
    return "queued";
  }

  async followUp(text: string): Promise<unknown> {
    this.queuedWhileIdle.push(text);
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

/** Let the pibot turn walk its awaits and reach pi's prompt(). */
async function flushTurn(): Promise<void> {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("steer at the instant a turn settles", () => {
  it("starts its own turn once the settled run ends", async () => {
    const pi = new SettledPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });

    const running = session.prompt("跑一下");
    await flushTurn();
    vi.useFakeTimers();
    const steering = session.steer("改用 JWT");
    pi.settle();
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);

    // Not parked in pi's queue, where no run would read it.
    expect(pi.queuedWhileIdle).toEqual([]);
    expect(pi.steers).toEqual([]);

    pi.finish();
    await running;
    await vi.advanceTimersByTimeAsync(0);
    expect(pi.prompts).toEqual([applyTimeStamp("跑一下", 1, "用户私聊"), applyTimeStamp("改用 JWT", 1, "用户私聊")]);

    pi.finish();
    await steering;
    await session.dispose();
  });
});
