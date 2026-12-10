import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createActivityTracker } from "./activity.js";

describe("activity tracker", () => {
  it("walks thinking → replying → tool → thinking → idle for a tool turn", () => {
    const tracker = createActivityTracker(() => 1_000);
    expect(tracker.onPiEvent({ type: "agent_start" })).toMatchObject({
      kind: "thinking",
      label: "思考中",
    });
    expect(
      tracker.onPiEvent({
        type: "message_update",
        message: { role: "assistant", content: [], timestamp: 1 },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "好", partial: {} },
      } as unknown as AgentSessionEvent),
    ).toMatchObject({ kind: "replying", label: "正在回复" });
    expect(
      tracker.onPiEvent({
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "bash",
        args: { command: "pnpm test" },
      }),
    ).toMatchObject({ kind: "tool", label: "正在运行 bash: pnpm test" });
    expect(
      tracker.onPiEvent({
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: { content: [] },
        isError: false,
      }),
    ).toMatchObject({ kind: "thinking", label: "思考中" });
    expect(tracker.onPiEvent({ type: "agent_settled", aborted: false })).toBeNull();
  });

  it("keeps one label for a tool that runs long, then goes back to thinking", () => {
    let clock = 1_000;
    const tracker = createActivityTracker(() => clock);
    tracker.onPiEvent({ type: "agent_start" });
    const started = tracker.onPiEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "pnpm test" },
    });
    expect(started).toMatchObject({ kind: "tool", since: 1_000 });
    // Five minutes in, the status line still says what is running; the client shows the age.
    clock = 1_000 + 5 * 60_000;
    expect(tracker.current()).toEqual(started);
    // A failed tool is not narrated as a failure: the next state is simply thinking again.
    expect(
      tracker.onPiEvent({
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: { content: [] },
        isError: true,
      }),
    ).toMatchObject({ kind: "thinking", label: "思考中" });
  });

  it("maps ask_user to waiting_input", () => {
    const tracker = createActivityTracker(() => 3);
    expect(
      tracker.onPiEvent({
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "ask_user",
        args: { question: "用哪个？", options: ["快的", "强的"] },
      }),
    ).toMatchObject({ kind: "waiting_input", label: "等你选择" });
  });

  it("does not re-emit the same label", () => {
    const tracker = createActivityTracker(() => 1);
    expect(tracker.onPiEvent({ type: "agent_start" })).toMatchObject({ kind: "thinking" });
    expect(tracker.onPiEvent({ type: "agent_start" })).toBeUndefined();
  });

  it("maps compaction to compacting then idle", () => {
    const tracker = createActivityTracker(() => 2);
    expect(tracker.onPiEvent({ type: "compaction_start", reason: "manual" })).toMatchObject({
      kind: "compacting",
      label: "正在压缩上下文",
    });
    expect(
      tracker.onPiEvent({
        type: "compaction_end",
        reason: "manual",
        result: undefined,
        aborted: false,
        willRetry: false,
      }),
    ).toBeNull();
  });

  it("goes back to thinking when a compaction ends inside a turn", () => {
    const tracker = createActivityTracker(() => 3);
    tracker.onPiEvent({ type: "agent_start" });
    tracker.onPiEvent({ type: "compaction_start", reason: "threshold" });
    expect(
      tracker.onPiEvent({
        type: "compaction_end",
        reason: "threshold",
        result: undefined,
        aborted: false,
        willRetry: true,
      }),
    ).toMatchObject({ kind: "thinking" });
  });
});
