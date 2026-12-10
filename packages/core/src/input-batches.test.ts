import { describe, expect, it, vi } from "vitest";
import { createInputBatches, JOB_BATCH_CLOSED, JOB_BATCH_STOPPED, type JobTurnInput } from "./input-batches.js";

describe("createInputBatches", () => {
  it("merges steers within window and rejects pending steers on abort vs resolves on dispose", async () => {
    vi.useFakeTimers();
    try {
      const injectSteer = vi.fn().mockResolvedValue(undefined);
      const batches = createInputBatches({
        injectSteer,
        deliverJobTurn: vi.fn().mockResolvedValue(undefined),
        abortRequested: () => false,
        steerMergeMs: 50,
      });

      const p1 = batches.enqueueSteer("wait", undefined, undefined, "c1");
      const p2 = batches.enqueueSteer("use JWT", undefined, undefined, "c2");
      vi.advanceTimersByTime(50);
      await Promise.all([p1, p2]);
      expect(injectSteer).toHaveBeenCalledWith("wait\nuse JWT", undefined, undefined, ["c1", "c2"]);

      const aborted = batches.enqueueSteer("stop");
      batches.abort();
      await expect(aborted).rejects.toThrow();

      const disposed = batches.enqueueSteer("bye");
      batches.dispose();
      await expect(disposed).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("batches job results until run ends and supports handoff via takePendingJobBatch", async () => {
    const turns: JobTurnInput[] = [];
    const deliverJobTurn = vi.fn(async (take: () => JobTurnInput) => {
      turns.push(take());
    });
    const batches = createInputBatches({
      injectSteer: vi.fn().mockResolvedValue(undefined),
      deliverJobTurn,
      abortRequested: () => false,
    });

    let endRun!: () => void;
    const ended = new Promise<void>((resolve) => {
      endRun = resolve;
    });
    const j1 = batches.batchJobResult("job 1", ended, ["id-1"]);
    const j2 = batches.batchJobResult("job 2", ended, ["id-2"]);
    expect(batches.hasPendingJobResults()).toBe(true);

    const handoff = batches.takePendingJobBatch();
    expect(batches.hasPendingJobResults()).toBe(false);
    expect(handoff?.texts).toEqual(["job 1", "job 2"]);
    expect(handoff?.jobResultIds).toEqual(["id-1", "id-2"]);

    endRun();
    await batches.deliverJobBatch(handoff!);
    await Promise.all([j1, j2]);
    expect(turns).toEqual([{ text: "job 1\n\njob 2", jobResultIds: ["id-1", "id-2"] }]);

    const failBatch = batches.batchJobResult("job 3", new Promise<void>(() => undefined), ["id-3"]);
    batches.dispose();
    await expect(failBatch).rejects.toThrow(JOB_BATCH_CLOSED);

    const stoppedBatches = createInputBatches({
      injectSteer: vi.fn().mockResolvedValue(undefined),
      deliverJobTurn,
      abortRequested: () => true,
    });
    await expect(stoppedBatches.batchJobResult("x", Promise.resolve(), ["id-4"])).rejects.toThrow(JOB_BATCH_STOPPED);
  });

  it("answers results that arrive during a batch's own turn once that turn ends", async () => {
    const turns: JobTurnInput[] = [];
    let endTurn!: () => void;
    const turnEnded = new Promise<void>((resolve) => {
      endTurn = resolve;
    });
    let lateResult: Promise<void> | undefined;
    const batches: ReturnType<typeof createInputBatches> = createInputBatches({
      injectSteer: vi.fn().mockResolvedValue(undefined),
      deliverJobTurn: async (take) => {
        turns.push(take());
        // The first turn is still going when another job finishes.
        if (turns.length === 1) {
          lateResult = batches.batchJobResult("job 2", turnEnded, ["id-2"]);
          endTurn();
          await turnEnded;
        }
      },
      abortRequested: () => false,
    });

    await batches.batchJobResult("job 1", Promise.resolve(), ["id-1"]);
    await lateResult;
    expect(turns).toEqual([
      { text: "job 1", jobResultIds: ["id-1"] },
      { text: "job 2", jobResultIds: ["id-2"] },
    ]);
    expect(batches.hasPendingJobResults()).toBe(false);
  });

  it("a stop while the batch waits for its turn fails the batch", async () => {
    let stoppedCheck: (() => boolean) | undefined;
    let release!: () => void;
    const batches = createInputBatches({
      injectSteer: vi.fn().mockResolvedValue(undefined),
      deliverJobTurn: async (_take, stopped) => {
        stoppedCheck = stopped;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (stopped()) throw new Error(JOB_BATCH_STOPPED);
      },
      abortRequested: () => false,
    });

    const result = batches.batchJobResult("job 1", Promise.resolve(), ["id-1"]);
    await vi.waitFor(() => expect(stoppedCheck).toBeDefined());
    batches.abort();
    expect(stoppedCheck?.()).toBe(true);
    release();
    await expect(result).rejects.toThrow(JOB_BATCH_STOPPED);
  });
});
