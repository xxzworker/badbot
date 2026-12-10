import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../store/db.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { migrate } from "../store/migrations.js";
import { JobRuntime, type JobMachine } from "./runtime.js";

afterEach(() => vi.useRealTimers());

it.each(["throw", 255, null] as const)("persists launch intent and reconciles a lost acknowledgement (%s) after restart", async (failure) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "pibot-launch-"));
  const db = openDb(":memory:");
  migrate(db);
  const repo = new JobsRepo(db);
  let trackedAtLaunch = false;
  let launches = 0;
  const machine: JobMachine = {
    id: "box", name: "测试机", dir,
    ssh: { exec: async (_host, command) => {
      if (command.includes("__PIBOT_STARTED__")) {
        launches += 1;
        trackedAtLaunch = repo.listRunning().length === 1;
        if (failure !== "throw") return { stdout: Buffer.alloc(0), stderr: Buffer.from("connection lost"), exitCode: failure };
      }
      throw new Error("acknowledgement lost");
    } },
  };
  const first = new JobRuntime({ repo, dataDir: dir, workspaceDir: dir, getMachine: () => machine });
  try {
    const starting = first.start("main", "deploy once", "部署");
    await expect(starting).resolves.toMatchObject({ status: "running", machine: "测试机" });
    expect(trackedAtLaunch).toBe(true);
    const job = first.list("main")[0];
    expect(job).toBeDefined();
    expect(job?.progress).toContain("启动结果待确认");
    expect(repo.get(job?.id ?? "")?.spec).toMatchObject({ launchPending: true });

    let pollCount = 0;
    const recovered = new JobRuntime({
      repo, dataDir: dir, workspaceDir: dir, remotePollMs: 10,
      findMachine: () => ({ ...machine, ssh: { exec: async (_host, command) => {
        expect(command).not.toContain("__PIBOT_STARTED__");
        pollCount += 1;
        if (pollCount === 1) return { stdout: Buffer.from("__PIBOT_POLL__ 0 - 0\n"), stderr: Buffer.alloc(0), exitCode: 0 };
        return { stdout: Buffer.from("__PIBOT_POLL__ 0 0 4\ndone"), stderr: Buffer.alloc(0), exitCode: 0 };
      } } }),
    });
    expect(recovered.recoverAfterRestart()).toBe(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(recovered.get(job?.id ?? "")?.status).toBe("running");
    expect(repo.get(job?.id ?? "")?.spec).toMatchObject({ launchPending: true });
    await vi.waitFor(() => expect(recovered.get(job?.id ?? "")?.status).toBe("succeeded"));
    expect(await recovered.log(job?.id ?? "")).toBe("done");
    expect(launches).toBe(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


/**
 * After a stop, the poll in flight may finish on real I/O, which fake timers do not run. Give it
 * bounded turns until the job leaves "running", instead of one 10 ms step a loaded CI runner can miss.
 */
async function untilEnded(runtime: JobRuntime, id: string): Promise<void> {
  for (let tick = 0; tick < 50 && runtime.get(id)?.status === "running"; tick += 1) {
    await vi.advanceTimersByTimeAsync(10);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

it("ends a launch-pending job once the owner stops it, instead of waiting out the give-up window", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "pibot-stop-launch-"));
  const db = openDb(":memory:");
  migrate(db);
  const repo = new JobsRepo(db);
  const machine: JobMachine = {
    id: "box", name: "测试机", dir,
    ssh: { exec: async (_host, command) => {
      if (command.includes("__PIBOT_STARTED__")) throw new Error("acknowledgement lost");
      // A poll: no runner and no exit file, because the launch never reached the machine.
      return { stdout: Buffer.from("__PIBOT_POLL__ 0 - 0\n"), stderr: Buffer.alloc(0), exitCode: 0 };
    } },
  };
  const runtime = new JobRuntime({ repo, dataDir: dir, workspaceDir: dir, remotePollMs: 10, getMachine: () => machine });
  try {
    const started = await runtime.start("main", "wait for pro", "等 pro");
    const id = started.id;
    expect(started.status).toBe("running");
    expect(repo.get(id)?.spec).toMatchObject({ launchPending: true });
    // Left alone, an uncertain launch is not proof of failure, so the job keeps reconciling.
    await vi.advanceTimersByTimeAsync(10);
    expect(runtime.get(id)?.status).toBe("running");
    expect(runtime.stop(id)).toBe(true);
    await untilEnded(runtime, id);
    expect(runtime.get(id)?.status).toBe("cancelled");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("kills what a launch still in flight puts on the machine after the owner stopped the job", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "pibot-stop-inflight-"));
  const db = openDb(":memory:");
  migrate(db);
  const repo = new JobsRepo(db);
  let land: (() => void) | undefined;
  const sent: string[] = [];
  const machine: JobMachine = {
    id: "box", name: "测试机", dir,
    ssh: { exec: async (_host, command) => {
      sent.push(command);
      if (command.includes("__PIBOT_STARTED__")) {
        await new Promise<void>((resolve) => { land = resolve; });
        return { stdout: Buffer.from("__PIBOT_STARTED__\n"), stderr: Buffer.alloc(0), exitCode: 0 };
      }
      return { stdout: Buffer.from("__PIBOT_POLL__ 0 - 0\n"), stderr: Buffer.alloc(0), exitCode: 0 };
    } },
  };
  const runtime = new JobRuntime({ repo, dataDir: dir, workspaceDir: dir, remotePollMs: 10, getMachine: () => machine });
  try {
    const starting = runtime.start("main", "wait for pro", "等 pro");
    await vi.waitFor(() => expect(land).toBeDefined());
    const id = repo.listRunning()[0]?.id ?? "";
    expect(runtime.stop(id)).toBe(true);
    await untilEnded(runtime, id);
    expect(runtime.get(id)?.status).toBe("cancelled");
    sent.length = 0;
    land?.();
    await starting;
    expect(sent.some((command) => command.includes("kill -KILL") && command.includes("rm -rf"))).toBe(true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
