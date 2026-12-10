import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { attachBotSession, type PiSessionLike } from "../session-runtime.js";
import { forgetStoppedRoomTurn, roomTurnFor, stopWaitingRoomTurn } from "./turn-context.js";

/**
 * Stopping one room must not reach into another.
 *
 * The room runtime asks the shared session to stop its room; the shared session keeps running
 * whatever it has for another room (or the owner's private chat) and drops a turn of the stopped
 * room that is still waiting for its place, before it reaches the model.
 */

/** The bot's shared session: one turn at a time, later prompts wait their place. */
class SharedPi implements PiSessionLike {
  readonly prompts: string[] = [];
  private streamingNow = false;
  private readonly releases: Array<() => void> = [];
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();

  get isStreaming(): boolean {
    return this.streamingNow;
  }

  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
    this.streamingNow = true;
    await new Promise<void>((resolve) => this.releases.push(resolve));
    this.streamingNow = false;
  }

  /** End the turn that is holding the session. */
  finish(): void {
    this.releases.shift()?.();
  }

  async steer(_text: string): Promise<void> {}

  async followUp(_text: string): Promise<void> {}

  async abort(): Promise<void> {
    this.streamingNow = false;
    this.finish();
  }

  async compact(): Promise<unknown> {
    return undefined;
  }

  getContextUsage(): undefined {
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

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("qf-rooms: a stopped room turn never reaches the model", () => {
  it("drops the turn a stop left waiting behind another room's turn", async () => {
    const pi = new SharedPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const team = session.prompt("[群聊消息 · 用户]\n团队里说", { roomId: "team" });
    await flushMicrotasks();
    expect(roomTurnFor("main")).toBe("team");
    const lab = session.prompt("[群聊消息 · 用户]\n实验室里说", { roomId: "lab" });
    await flushMicrotasks();
    expect(pi.prompts).toHaveLength(1);

    // The owner stops the lab room: the shared session is busy with team, so lab is only marked.
    stopWaitingRoomTurn("main", "lab");
    pi.finish();
    await team;
    await lab;

    expect(pi.prompts).toHaveLength(1);
    expect(pi.prompts[0]).toContain("团队里说");
    expect(roomTurnFor("main")).toBeUndefined();
    await session.dispose();
  });

  it("keeps a mark from an earlier stop out of the room's next turn", async () => {
    const pi = new SharedPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    // A stop that arrived when nothing was waiting for this room must not swallow the next turn.
    stopWaitingRoomTurn("main", "team");
    forgetStoppedRoomTurn("main", "team");
    const turn = session.prompt("[群聊消息 · 用户]\n再说一次", { roomId: "team" });
    await flushMicrotasks();
    expect(pi.prompts).toHaveLength(1);
    expect(pi.prompts[0]).toContain("再说一次");
    pi.finish();
    await turn;
    await session.dispose();
  });

  it("leaves the owner's private turn alone when a room is stopped", async () => {
    const pi = new SharedPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const owner = session.prompt("私聊一句");
    await flushMicrotasks();
    const room = session.prompt("[群聊消息 · 用户]\n群里说", { roomId: "team" });
    await flushMicrotasks();
    expect(pi.prompts).toHaveLength(1);
    stopWaitingRoomTurn("main", "team");
    pi.finish();
    await owner;
    await room;
    expect(pi.prompts).toHaveLength(1);
    expect(pi.prompts[0]).toContain("私聊一句");
    await session.dispose();
  });
});
