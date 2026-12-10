import type { ImageContent } from "@earendil-works/pi-ai";
import type { Attachment } from "@pibot/protocol";
import type { PendingJobBatch } from "./bot-session.js";
import { STEER_MERGE_MS, userAbortError } from "./session-events.js";

/** Shown to the owner after 后台任务「X」的结果没能送达：. */
export const JOB_BATCH_STOPPED = "你停止了这一轮，结果下次启动时再送。";
export const JOB_BATCH_CLOSED = "会话已关闭，结果下次启动时再送。";

type BatchWaiter = { resolve: () => void; reject: (error: unknown) => void };

type SteerBatch = {
  texts: string[];
  clientIds: string[];
  images: ImageContent[];
  attachments: Attachment[];
  waiters: BatchWaiter[];
};

type JobBatch = {
  texts: string[];
  jobResultIds: string[];
  waiters: BatchWaiter[];
  /** The owner stopped (or the session closed) while this batch waited for its turn. */
  aborted: boolean;
};

/** What a job batch's turn sends: taken right before the turn starts, so later results join it. */
export type JobTurnInput = { text: string; jobResultIds: string[] };

export interface InputBatchesDeps {
  injectSteer: (
    text: string,
    images?: ImageContent[],
    attachments?: Attachment[],
    clientIds?: string[],
  ) => Promise<void>;
  /**
   * Give job results a turn of their own once no private run is going (never pi's queue inside
   * another run). Calls take() right before the turn starts; throws when stopped() turns true or
   * the session closes while it waits.
   */
  deliverJobTurn: (take: () => JobTurnInput, stopped: () => boolean) => Promise<void>;
  abortRequested: () => boolean;
  steerMergeMs?: number;
}

export interface InputBatches {
  enqueueSteer(text: string, images?: ImageContent[], attachments?: Attachment[], clientId?: string): Promise<void>;
  batchJobResult(text: string, ended: Promise<void>, jobResultIds: string[]): Promise<void>;
  hasPendingJobResults(): boolean;
  takePendingJobBatch(): PendingJobBatch | undefined;
  deliverJobBatch(batch: PendingJobBatch): Promise<void>;
  abort(): void;
  dispose(): void;
}

/**
 * Coalesces rapid owner steers within STEER_MERGE_MS and batches completed job results
 * that arrive while a private run is in progress.
 */
export function createInputBatches(deps: InputBatchesDeps): InputBatches {
  const steerMergeMs = deps.steerMergeMs ?? STEER_MERGE_MS;
  let steerBatch: SteerBatch | undefined;
  let steerTimer: ReturnType<typeof setTimeout> | undefined;
  let jobBatch: JobBatch | undefined;
  let flushingBatch: JobBatch | undefined;

  async function flushSteers(): Promise<void> {
    const batch = steerBatch;
    steerBatch = undefined;
    steerTimer = undefined;
    if (batch === undefined) return;
    const images = batch.images.length > 0 ? batch.images : undefined;
    const attachments = batch.attachments.length > 0 ? batch.attachments : undefined;
    try {
      await deps.injectSteer(batch.texts.join("\n"), images, attachments, batch.clientIds);
      for (const waiter of batch.waiters) waiter.resolve();
    } catch (error) {
      for (const waiter of batch.waiters) waiter.reject(error);
    }
  }

  /** The batch fails as a whole: no job in it counts as delivered, each is handed over again later. */
  function failJobBatch(reason: string): void {
    const batch = jobBatch;
    jobBatch = undefined;
    for (const waiter of batch?.waiters ?? []) waiter.reject(new Error(reason));
    if (flushingBatch !== undefined) flushingBatch.aborted = true;
  }

  /** Results that arrived while `target` waited for its turn are answered in that same turn. */
  function mergePendingBatch(target: JobBatch): void {
    if (jobBatch === undefined) return;
    target.texts.push(...jobBatch.texts);
    target.jobResultIds.push(...jobBatch.jobResultIds);
    target.waiters.push(...jobBatch.waiters);
    jobBatch = undefined;
  }

  async function deliverOwnedBatch(batch: JobBatch): Promise<void> {
    flushingBatch = batch;
    try {
      await deps.deliverJobTurn(
        () => {
          mergePendingBatch(batch);
          return { text: batch.texts.join("\n\n"), jobResultIds: [...batch.jobResultIds] };
        },
        () => batch.aborted,
      );
      if (flushingBatch === batch) {
        flushingBatch = undefined;
        for (const waiter of batch.waiters) waiter.resolve();
      }
    } catch (error) {
      if (flushingBatch === batch) {
        flushingBatch = undefined;
        for (const waiter of batch.waiters) waiter.reject(error);
      }
      throw error;
    } finally {
      // Results that arrived during this batch's own turn found the flush busy; they get theirs now.
      if (flushingBatch === undefined && jobBatch !== undefined) void flushJobResults();
    }
  }

  async function flushJobResults(): Promise<void> {
    // A flush already waiting takes newer results into its turn right before it starts.
    if (flushingBatch !== undefined) return;
    const batch = jobBatch;
    jobBatch = undefined;
    if (batch === undefined) return;
    await deliverOwnedBatch(batch).catch(() => undefined);
  }

  function enqueueSteer(
    text: string,
    images?: ImageContent[],
    attachments?: Attachment[],
    clientId?: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (steerBatch === undefined) {
        steerBatch = { texts: [], clientIds: [], images: [], attachments: [], waiters: [] };
        steerTimer = setTimeout(() => void flushSteers(), steerMergeMs);
      }
      steerBatch.texts.push(text);
      if (clientId !== undefined) steerBatch.clientIds.push(clientId);
      steerBatch.images.push(...(images ?? []));
      steerBatch.attachments.push(...(attachments ?? []));
      steerBatch.waiters.push({ resolve, reject });
    });
  }

  function batchJobResult(text: string, ended: Promise<void>, jobResultIds: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      // The owner stopped this run and does not want to hear more now.
      if (deps.abortRequested()) {
        reject(new Error(JOB_BATCH_STOPPED));
        return;
      }
      if (jobBatch === undefined) {
        jobBatch = { texts: [], jobResultIds: [], waiters: [], aborted: false };
        void ended.then(flushJobResults);
      }
      jobBatch.texts.push(text);
      jobBatch.jobResultIds.push(...jobResultIds);
      jobBatch.waiters.push({ resolve, reject });
    });
  }

  function takePendingJobBatch(): PendingJobBatch | undefined {
    const active = flushingBatch;
    const queued = jobBatch;
    flushingBatch = undefined;
    jobBatch = undefined;
    if (active === undefined && queued === undefined) return undefined;
    const waiters = [...(active?.waiters ?? []), ...(queued?.waiters ?? [])];
    return {
      texts: [...(active?.texts ?? []), ...(queued?.texts ?? [])],
      jobResultIds: [...(active?.jobResultIds ?? []), ...(queued?.jobResultIds ?? [])],
      resolve: () => {
        for (const waiter of waiters) waiter.resolve();
      },
      reject: (error: unknown) => {
        for (const waiter of waiters) waiter.reject(error);
      },
    };
  }

  async function deliverJobBatch(batch: PendingJobBatch): Promise<void> {
    if (batch.texts.length === 0) {
      batch.resolve();
      return;
    }
    await deliverOwnedBatch({
      texts: [...batch.texts],
      jobResultIds: [...batch.jobResultIds],
      waiters: [{ resolve: () => batch.resolve(), reject: (error: unknown) => batch.reject(error) }],
      aborted: false,
    });
  }

  return {
    enqueueSteer,
    batchJobResult,
    hasPendingJobResults: () => jobBatch !== undefined || flushingBatch !== undefined,
    takePendingJobBatch,
    deliverJobBatch,
    abort: () => {
      if (steerTimer !== undefined) clearTimeout(steerTimer);
      const cancelledSteers = steerBatch;
      steerBatch = undefined;
      steerTimer = undefined;
      for (const waiter of cancelledSteers?.waiters ?? []) waiter.reject(userAbortError());
      // Stopping means "no more now": results held for this run are not answered in a new turn.
      failJobBatch(JOB_BATCH_STOPPED);
    },
    dispose: () => {
      if (steerTimer !== undefined) clearTimeout(steerTimer);
      for (const waiter of steerBatch?.waiters ?? []) waiter.resolve();
      steerBatch = undefined;
      steerTimer = undefined;
      // Not delivered: the jobs stay owed and are handed over again (redeliverPending).
      failJobBatch(JOB_BATCH_CLOSED);
    },
  };
}
