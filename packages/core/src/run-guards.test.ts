import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it, vi } from "vitest";
import { UNARMED_PROMISE_CUSTOM_TYPE, UNARMED_PROMISE_NOTE } from "./later-promise.js";
import { createRunGuards } from "./run-guards.js";
import { MAX_IDENTICAL_TOOL_CALLS, MAX_STEPS_PER_RUN, STEP_LIMIT_NOTE } from "./session-events.js";

describe("createRunGuards", () => {
  it("trips tool-loop guard and step limit with abort and notice", async () => {
    const emitted: ServerEvent[] = [];
    const abort = vi.fn().mockResolvedValue(undefined);
    const endRun = vi.fn();
    const persistEntry = vi.fn().mockReturnValue("entry-1");

    const guards = createRunGuards({
      botId: "b1",
      defaultTrigger: "chat",
      now: () => 100,
      newId: () => "id-1",
      emit: (events) => emitted.push(...events),
      session: { abort },
      persistEntry,
      flushCancelledTools: () => [],
      endRun,
      roomId: () => undefined,
      lane: () => "interactive",
      lanePrompt: () => "",
      abortRequested: () => false,
    });

    guards.resetForRun();
    for (let i = 0; i < MAX_IDENTICAL_TOOL_CALLS; i += 1) {
      guards.guardToolLoop({
        type: "tool_execution_start",
        toolCallId: `tc-${i}`,
        toolName: "bash",
        args: i % 2 === 0 ? { a: 1, b: 2 } : { b: 2, a: 1 },
      });
    }
    expect(guards.noticed()).toBe(true);
    expect(endRun).toHaveBeenCalledWith("error");
    await Promise.resolve();
    expect(abort).toHaveBeenCalledTimes(1);

    // Step limit resets on resetForRun and trips at MAX_STEPS_PER_RUN tool rounds.
    guards.resetForRun();
    expect(guards.noticed()).toBe(false);
    for (let i = 0; i < MAX_STEPS_PER_RUN; i += 1) {
      guards.onAssistantMessageEnd({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: `c-${i}`, name: "bash", arguments: {} }],
        } as never,
      });
    }
    expect(guards.noticed()).toBe(true);
    expect(emitted.some((e) => e.type === "message.end" && e.message.text === STEP_LIMIT_NOTE)).toBe(true);
  });

  it("nudges unarmed later-step promise unless background work or routine armed the run", () => {
    const sendCustomMessage = vi.fn().mockResolvedValue(undefined);
    const guards = createRunGuards({
      botId: "b1",
      defaultTrigger: "chat",
      now: () => 100,
      newId: () => "id-1",
      emit: () => undefined,
      session: { abort: vi.fn().mockResolvedValue(undefined), sendCustomMessage },
      persistEntry: () => undefined,
      flushCancelledTools: () => [],
      endRun: () => undefined,
      roomId: () => undefined,
      lane: () => "interactive",
      lanePrompt: () => "",
      abortRequested: () => false,
    });

    guards.resetForRun();
    guards.onAssistantMessageEnd({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "好的，等它跑完我再通知你。" }],
      } as never,
    });
    expect(sendCustomMessage).toHaveBeenCalledWith(
      { customType: UNARMED_PROMISE_CUSTOM_TYPE, content: UNARMED_PROMISE_NOTE, display: false },
      { triggerTurn: true },
    );

    sendCustomMessage.mockClear();
    guards.resetForRun();
    guards.trackArming({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "bash",
      args: { background: true },
    });
    guards.onAssistantMessageEnd({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "好的，等它跑完我再通知你。" }],
      } as never,
    });
    expect(sendCustomMessage).not.toHaveBeenCalled();
  });
});
