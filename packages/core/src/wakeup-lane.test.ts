import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it } from "vitest";
import { messageUserBubbleId, MESSAGE_USER_TOOL_NAME } from "./tools/message-user.js";
import { JOB_DONE_PREFIX, WAKEUP_FOLLOWUP_PREFIX } from "./wakeup-format.js";
import { createWakeupLane } from "./wakeup-lane.js";

function makeAssistantStream(id: string, text: string): ServerEvent[] {
  return [
    { type: "message.start", message: { id, botId: "b1", role: "assistant", text: "", createdAt: 1 } },
    { type: "message.delta", botId: "b1", messageId: id, textDelta: text },
    { type: "message.end", botId: "b1", messageId: id, message: { id, botId: "b1", role: "assistant", text, createdAt: 1 } },
  ];
}

describe("createWakeupLane", () => {
  it("buffers autonomous assistant text and drops NO_REPLY into a silent.turn summary", () => {
    let clock = 1000;
    const wakeup = createWakeupLane({
      botId: "b1",
      now: () => clock,
      newId: () => "id-1",
      emit: () => undefined,
      persistEntry: () => undefined,
      roomId: () => undefined,
    });

    wakeup.resetForRun();
    expect(wakeup.beginUserMessage(`${WAKEUP_FOLLOWUP_PREFIX} 检查磁盘`)).toBe("autonomous");

    // User wakeup prompt itself is hidden.
    expect(
      wakeup.rewrite([
        { type: "message.start", message: { id: "u1", botId: "b1", role: "user", text: `${WAKEUP_FOLLOWUP_PREFIX} 检查磁盘`, createdAt: 1 } },
      ]),
    ).toEqual([]);

    wakeup.recordTool("bash");
    clock = 1500;

    // Buffer start + delta, then flush NO_REPLY as silent.turn.
    const events = makeAssistantStream("a1", "NO_REPLY");
    expect(wakeup.rewrite([events[0]!])).toEqual([]);
    expect(wakeup.rewrite([events[1]!])).toEqual([]);
    expect(wakeup.rewrite([events[2]!])).toEqual([
      {
        type: "silent.turn",
        botId: "b1",
        reason: "wakeup",
        at: 1500,
        summary: { tools: 1, durationMs: 500, lastTool: "bash" },
      },
    ]);
  });

  it("flushes real autonomous speech with wakeup/job origin and suppresses duplicate silent.turn after message_user", () => {
    const wakeup = createWakeupLane({
      botId: "b1",
      now: () => 200,
      newId: () => "id-2",
      emit: () => undefined,
      persistEntry: () => undefined,
      roomId: () => undefined,
    });

    wakeup.resetForRun();
    wakeup.beginUserMessage(`${WAKEUP_FOLLOWUP_PREFIX} 巡检`);
    const delivered = wakeup.rewrite(makeAssistantStream("a1", "一切正常"));
    expect(delivered).toHaveLength(3);
    expect(delivered[0]).toMatchObject({ type: "message.start", message: { origin: "wakeup", text: "" } });
    expect(delivered[2]).toMatchObject({ type: "message.end", message: { origin: "wakeup", text: "一切正常" } });

    // If message_user spoke already, trailing NO_REPLY produces neither silent.turn at flush nor on settle.
    wakeup.resetAfterSettle();
    wakeup.resetForRun();
    wakeup.beginUserMessage(`${JOB_DONE_PREFIX} build`);
    const bubbleId = messageUserBubbleId("tc-1");
    wakeup.onAssistantMessageEnd({ content: [{ type: "toolCall", name: MESSAGE_USER_TOOL_NAME }] });
    const bubble = wakeup.rewrite([
      { type: "message.start", message: { id: bubbleId, botId: "b1", role: "assistant", text: "跑完了", createdAt: 2 } },
    ]);
    expect(bubble[0]).toMatchObject({ type: "message.start", message: { origin: "job" } });
    expect(wakeup.rewrite(makeAssistantStream("a2", "NO_REPLY"))).toEqual([]);
    expect(wakeup.takeSilentTurnOnSettle()).toEqual([]);
  });

  it("deduplicates fallback job-end lines across retries", () => {
    let clock = 10_000;
    const emitted: ServerEvent[] = [];
    const wakeup = createWakeupLane({
      botId: "b1",
      now: () => clock,
      newId: () => "id-3",
      emit: (events) => emitted.push(...events),
      persistEntry: () => "entry-1",
      roomId: () => undefined,
    });

    const jobPrompt = `${JOB_DONE_PREFIX} 检查日志`;
    wakeup.beginUserMessage(jobPrompt);
    wakeup.emitJobEndLines(jobPrompt);
    expect(emitted.filter((e) => e.type === "message.end")).toHaveLength(1);

    clock += 1_000;
    wakeup.emitJobEndLines(jobPrompt);
    expect(emitted.filter((e) => e.type === "message.end")).toHaveLength(1);
  });
});
