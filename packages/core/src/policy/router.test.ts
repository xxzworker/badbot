import { describe, expect, it } from "vitest";
import { decideInbound } from "./router.js";
import type { BusyInputMode, BusyState, InboundKind } from "./types.js";

const idle: BusyState = { running: false, activeJobs: 0, compacting: false };
const idleButCompacting: BusyState = {
  running: false,
  activeJobs: 0,
  compacting: true,
};
const busy: BusyState = { running: true, activeJobs: 0, compacting: false };
const busyWithJobs: BusyState = { running: true, activeJobs: 2, compacting: false };
const busyCompacting: BusyState = { running: true, activeJobs: 0, compacting: true };
const busyWithJobsAndCompacting: BusyState = {
  running: true,
  activeJobs: 1,
  compacting: true,
};

const MODES: BusyInputMode[] = ["steer", "queue", "interrupt"];
const KINDS: InboundKind[] = ["user", "wakeup", "job_done"];

describe("decideInbound when idle", () => {
  it("prompts a human message", () => {
    expect(decideInbound({ kind: "user" }, idle, "steer")).toEqual({
      action: "prompt",
      reason: "idle",
    });
  });

  it("prompts for every kind and mode combination", () => {
    for (const kind of KINDS) {
      for (const mode of MODES) {
        expect(decideInbound({ kind }, idle, mode)).toEqual({
          action: "prompt",
          reason: "idle",
        });
      }
    }
  });

  it("prompts a wakeup while idle", () => {
    expect(decideInbound({ kind: "wakeup" }, idle, "queue")).toEqual({
      action: "prompt",
      reason: "idle",
    });
  });

  it("prompts a finished job while idle", () => {
    expect(decideInbound({ kind: "job_done" }, idle, "interrupt")).toEqual({
      action: "prompt",
      reason: "idle",
    });
  });

  it("ignores attached images while idle", () => {
    expect(
      decideInbound({ kind: "user", hasImages: true }, idle, "steer"),
    ).toEqual({ action: "prompt", reason: "idle" });
  });

  it("prompts an interrupted human message with images while idle", () => {
    expect(
      decideInbound({ kind: "user", hasImages: true }, idle, "interrupt"),
    ).toEqual({ action: "prompt", reason: "idle" });
  });

  it("queues a human message while idle compacting instead of prompting", () => {
    expect(decideInbound({ kind: "user" }, idleButCompacting, "steer")).toEqual({
      action: "follow_up",
      reason: "compacting",
    });
  });

  it("defers a wakeup while idle compacting", () => {
    expect(decideInbound({ kind: "wakeup" }, idleButCompacting, "steer")).toEqual({
      action: "defer",
      reason: "wakeup-while-compacting",
    });
  });

  it("queues a finished job while idle compacting", () => {
    expect(decideInbound({ kind: "job_done" }, idleButCompacting, "interrupt")).toEqual({
      action: "follow_up",
      reason: "job-done-while-compacting",
    });
  });
});

describe("decideInbound when busy: wakeup", () => {
  it("defers a wakeup instead of injecting it", () => {
    expect(decideInbound({ kind: "wakeup" }, busy, "steer")).toEqual({
      action: "defer",
      reason: "wakeup-while-busy",
    });
  });

  it("defers a wakeup regardless of the busy mode", () => {
    for (const mode of MODES) {
      expect(decideInbound({ kind: "wakeup" }, busy, mode)).toEqual({
        action: "defer",
        reason: "wakeup-while-busy",
      });
    }
  });

  it("defers a wakeup even with images attached", () => {
    expect(
      decideInbound({ kind: "wakeup", hasImages: true }, busy, "steer"),
    ).toEqual({ action: "defer", reason: "wakeup-while-busy" });
  });

  it("defers a wakeup while compacting", () => {
    expect(decideInbound({ kind: "wakeup" }, busyCompacting, "interrupt")).toEqual({
      action: "defer",
      reason: "wakeup-while-busy",
    });
  });

  it("defers a wakeup while background jobs are running", () => {
    expect(decideInbound({ kind: "wakeup" }, busyWithJobs, "steer")).toEqual({
      action: "defer",
      reason: "wakeup-while-busy",
    });
  });
});

describe("decideInbound when busy: job_done", () => {
  it("queues a finished job as a follow-up", () => {
    expect(decideInbound({ kind: "job_done" }, busy, "steer")).toEqual({
      action: "follow_up",
      reason: "job-done-while-busy",
    });
  });

  it("queues a finished job regardless of the busy mode", () => {
    for (const mode of MODES) {
      expect(decideInbound({ kind: "job_done" }, busy, mode)).toEqual({
        action: "follow_up",
        reason: "job-done-while-busy",
      });
    }
  });

  it("queues a finished job even with images attached", () => {
    expect(
      decideInbound({ kind: "job_done", hasImages: true }, busy, "steer"),
    ).toEqual({ action: "follow_up", reason: "job-done-while-busy" });
  });

  it("queues a finished job while compacting", () => {
    expect(decideInbound({ kind: "job_done" }, busyCompacting, "interrupt")).toEqual({
      action: "follow_up",
      reason: "job-done-while-busy",
    });
  });

  it("queues a finished job while other jobs are still running", () => {
    expect(decideInbound({ kind: "job_done" }, busyWithJobs, "steer")).toEqual({
      action: "follow_up",
      reason: "job-done-while-busy",
    });
  });
});

describe("decideInbound when busy: user with queue mode", () => {
  it("queues the message", () => {
    expect(decideInbound({ kind: "user" }, busy, "queue")).toEqual({
      action: "follow_up",
      reason: "queue",
    });
  });

  it("queues even when jobs and compaction would demote an interrupt", () => {
    expect(
      decideInbound({ kind: "user" }, busyWithJobsAndCompacting, "queue"),
    ).toEqual({ action: "follow_up", reason: "queue" });
  });

  it("does not downgrade for images because the action is not steer", () => {
    expect(
      decideInbound({ kind: "user", hasImages: true }, busy, "queue"),
    ).toEqual({ action: "follow_up", reason: "queue" });
  });
});

describe("decideInbound when busy: user with steer mode", () => {
  it("steers the message into the running turn", () => {
    expect(decideInbound({ kind: "user" }, busy, "steer")).toEqual({
      action: "steer",
      reason: "steer",
    });
  });

  it("treats an explicit hasImages: false as no images", () => {
    expect(
      decideInbound({ kind: "user", hasImages: false }, busy, "steer"),
    ).toEqual({ action: "steer", reason: "steer" });
  });

  it("downgrades images to a follow-up without demotedFrom", () => {
    expect(
      decideInbound({ kind: "user", hasImages: true }, busy, "steer"),
    ).toEqual({ action: "follow_up", reason: "steer-images-to-follow-up" });
  });

  it("queues while compacting instead of steering into the lock", () => {
    expect(decideInbound({ kind: "user" }, busyCompacting, "steer")).toEqual({
      action: "follow_up",
      reason: "compacting",
    });
  });

  it("steers while background jobs are running", () => {
    expect(decideInbound({ kind: "user" }, busyWithJobs, "steer")).toEqual({
      action: "steer",
      reason: "steer",
    });
  });
});

describe("decideInbound when busy: user with interrupt mode", () => {
  it("aborts and prompts when the session is free of jobs and compaction", () => {
    expect(decideInbound({ kind: "user" }, busy, "interrupt")).toEqual({
      action: "abort_then_prompt",
      reason: "interrupt",
    });
  });

  it("aborts and prompts even when images are attached", () => {
    expect(
      decideInbound({ kind: "user", hasImages: true }, busy, "interrupt"),
    ).toEqual({ action: "abort_then_prompt", reason: "interrupt" });
  });

  it("demotes to follow_up when background jobs are running", () => {
    expect(decideInbound({ kind: "user" }, busyWithJobs, "interrupt")).toEqual({
      action: "follow_up",
      demotedFrom: "interrupt",
      reason: "interrupt-demoted-active-jobs",
    });
  });

  it("prefers the active-jobs reason when compacting too", () => {
    expect(
      decideInbound({ kind: "user" }, busyWithJobsAndCompacting, "interrupt"),
    ).toEqual({
      action: "follow_up",
      demotedFrom: "interrupt",
      reason: "interrupt-demoted-active-jobs",
    });
  });

  it("demotes to follow_up while compacting", () => {
    expect(decideInbound({ kind: "user" }, busyCompacting, "interrupt")).toEqual({
      action: "follow_up",
      demotedFrom: "interrupt",
      reason: "interrupt-demoted-compacting",
    });
  });

  it("keeps the demotion reason when images are attached", () => {
    expect(
      decideInbound({ kind: "user", hasImages: true }, busyWithJobs, "interrupt"),
    ).toEqual({
      action: "follow_up",
      demotedFrom: "interrupt",
      reason: "interrupt-demoted-active-jobs",
    });
  });
});
