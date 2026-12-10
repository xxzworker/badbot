import type { BotActivity } from "@pibot/protocol";
import { describe, expect, it, vi } from "vitest";
import { COMPACTING_SHOWN_AFTER_MS, createSessionCompaction } from "./session-compaction.js";
import { SessionBusyError } from "./session-busy.js";

describe("createSessionCompaction", () => {
  it("delays showing compacting activity until COMPACTING_SHOWN_AFTER_MS and cancels on quick end", () => {
    vi.useFakeTimers();
    try {
      const activities: Array<BotActivity | null | undefined> = [];
      const compaction = createSessionCompaction({
        botId: "b1",
        session: { isStreaming: false, compact: vi.fn().mockResolvedValue(undefined) },
        now: () => 100,
        emitActivity: (next) => activities.push(next),
        hasRun: () => false,
        isSettlingRun: () => false,
        waitOutSettlingRun: async () => undefined,
        disposed: () => false,
        abortRequested: () => false,
      });

      const compactingActivity: BotActivity = { kind: "compacting", label: "正在压缩上下文", since: 100 };
      compaction.onCompactionStart();
      compaction.handleActivity({ type: "compaction_start", reason: "threshold" }, compactingActivity);
      expect(activities).toEqual([]);

      vi.advanceTimersByTime(COMPACTING_SHOWN_AFTER_MS - 1);
      expect(activities).toEqual([]);

      vi.advanceTimersByTime(1);
      expect(activities).toEqual([compactingActivity]);

      compaction.onCompactionEnd();
      compaction.handleActivity(
        { type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false },
        null,
      );
      expect(activities).toEqual([compactingActivity, null]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues busy compact and rejects duplicate compact while already compacting", async () => {
    const setCompactRequested = vi.fn();
    let releaseCompact!: () => void;
    const compactMock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseCompact = resolve;
        }),
    );
    const compaction = createSessionCompaction({
      botId: "b1",
      session: { isStreaming: false, compact: compactMock },
      now: () => 1,
      emitActivity: () => undefined,
      setCompactRequested,
      hasRun: () => false,
      isSettlingRun: () => false,
      waitOutSettlingRun: async () => undefined,
      disposed: () => false,
      abortRequested: () => false,
    });

    const first = compaction.compact();
    await expect(compaction.compact()).rejects.toThrow(SessionBusyError);
    releaseCompact();
    await first;
  });
});
