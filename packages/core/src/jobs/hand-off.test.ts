import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { JobView } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalGate } from "../exec/gate.js";
import { createShellToolDefinitions } from "../exec/shell-tools.js";
import type { SshManager } from "../remote/ssh.js";
import { createSshTool } from "../remote/tool.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { migrate } from "../store/migrations.js";
import { openDb } from "../store/db.js";
import { closeQuietly } from "../store/test-helpers.js";
import { textToolResult } from "../tools/result.js";
import { JobRuntime, MAX_RUNNING_JOBS_PER_BOT, type TaskResult, type TaskRunner } from "./runtime.js";
import { foregroundHandOff, HAND_OFF_AFTER_MS, HAND_OFF_LIMIT_MS, runHandingOff, type ForegroundHandOff, type HandOffCall } from "./tools.js";

const databases: DatabaseSync[] = [];
const directories: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) closeQuietly(db);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type Result = ReturnType<typeof textToolResult>;

const build: HandOffCall = { title: "构建", command: "npm run build" };

function openRuntime(): { db: DatabaseSync; dir: string; runtime: JobRuntime } {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db);
  const dir = mkdtempSync(join(tmpdir(), "pibot-handoff-"));
  directories.push(dir);
  return { db, dir, runtime: new JobRuntime({ repo: new JobsRepo(db), dataDir: dir, workspaceDir: dir }) };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Starts the runner at once, as JobRuntime.startTask does, and keeps what it needs. */
function fakeHandOff(options: { waiting: () => boolean; fail?: boolean }) {
  const jobs: Array<{ title: string; result: Promise<TaskResult>; stop: () => void; reports: string[] }> = [];
  let attempts = 0;
  const handOff: ForegroundHandOff = {
    ownerWaiting: options.waiting,
    start: async (call: HandOffCall, run: TaskRunner) => {
      attempts += 1;
      if (options.fail === true) throw new Error("disk full");
      const controller = new AbortController();
      const reports: string[] = [];
      jobs.push({ title: call.title, result: run(controller.signal, (text) => reports.push(text), "job-1"), stop: () => controller.abort(), reports });
      return { id: "job-1", botId: "main", kind: "shell", title: call.title, status: "running", startedAt: Date.now() } as JobView;
    },
  };
  return { handOff, jobs, attempts: () => attempts };
}

function callFor(started: Array<AbortSignal | undefined>, call: Promise<Result>) {
  return async (signal: AbortSignal | undefined): Promise<Result> => {
    started.push(signal);
    return call;
  };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? "").join("");
}

describe("runHandingOff", () => {
  it("leaves a long command alone when nobody writes", async () => {
    vi.useFakeTimers();
    const { handOff, jobs } = fakeHandOff({ waiting: () => false });
    const call = deferred<Result>();
    const tool = runHandingOff(handOff, build, undefined, undefined, callFor([], call.promise));
    await vi.advanceTimersByTimeAsync(60_000);
    call.resolve(textToolResult("ok"));
    expect(textOf(await tool)).toBe("ok");
    expect(jobs).toHaveLength(0);
  });

  it("leaves no listener on the turn's signal once a command ends", async () => {
    const turn = new AbortController();
    const { handOff } = fakeHandOff({ waiting: () => false });
    for (let index = 0; index < 12; index += 1) {
      await runHandingOff(handOff, build, turn.signal, undefined, async () => textToolResult("ok"));
      await expect(
        runHandingOff(handOff, build, turn.signal, undefined, async () => Promise.reject(new Error("exit 1"))),
      ).rejects.toThrow("exit 1");
    }
    expect(getEventListeners(turn.signal, "abort")).toHaveLength(0);
  });

  it("lets a short command finish even when the owner is waiting", async () => {
    vi.useFakeTimers();
    const { handOff, jobs } = fakeHandOff({ waiting: () => true });
    const call = deferred<Result>();
    const tool = runHandingOff(handOff, build, undefined, undefined, callFor([], call.promise));
    await vi.advanceTimersByTimeAsync(HAND_OFF_AFTER_MS - 2_000);
    call.resolve(textToolResult("ok"));
    expect(textOf(await tool)).toBe("ok");
    expect(jobs).toHaveLength(0);
  });

  it("moves a long command to the background once the owner writes, and the job gets its result", async () => {
    vi.useFakeTimers();
    let waiting = false;
    const { handOff, jobs } = fakeHandOff({ waiting: () => waiting });
    const turn = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const call = deferred<Result>();
    const tool = runHandingOff(handOff, { title: "全量测试", command: "npm test" }, turn.signal, undefined, callFor(signals, call.promise));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(jobs).toHaveLength(0);
    waiting = true;
    await vi.advanceTimersByTimeAsync(1_000);
    const answer = textOf(await tool);
    expect(answer).toContain("转到后台");
    expect(answer).toContain("任务 job-1");
    expect(answer).toContain("先回用户");
    expect(jobs.map((job) => job.title)).toEqual(["全量测试"]);
    // The turn's stop no longer reaches the command; it belongs to the job now.
    turn.abort();
    expect(signals[0]?.aborted).toBe(false);
    call.resolve(textToolResult("12 passed\nexit 0", { exitCode: 0 }));
    expect(await jobs[0]?.result).toEqual({ status: "succeeded", text: "12 passed\nexit 0", exitCode: 0 });
  });

  it("still stops a command that has not moved when the turn stops", async () => {
    vi.useFakeTimers();
    const { handOff } = fakeHandOff({ waiting: () => false });
    const turn = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const call = deferred<Result>();
    const tool = runHandingOff(handOff, build, turn.signal, undefined, callFor(signals, call.promise));
    await vi.advanceTimersByTimeAsync(3_000);
    turn.abort();
    expect(signals[0]?.aborted).toBe(true);
    call.reject(new Error("Command aborted"));
    await expect(tool).rejects.toThrow("Command aborted");
  });

  it("stops the command when its job is stopped", async () => {
    vi.useFakeTimers();
    const { handOff, jobs } = fakeHandOff({ waiting: () => true });
    const signals: Array<AbortSignal | undefined> = [];
    const call = deferred<Result>();
    const tool = runHandingOff(handOff, build, undefined, undefined, callFor(signals, call.promise));
    await vi.advanceTimersByTimeAsync(HAND_OFF_AFTER_MS + 1_000);
    await tool;
    jobs[0]?.stop();
    expect(signals[0]?.aborted).toBe(true);
    call.reject(new Error("Command aborted"));
    expect(await jobs[0]?.result).toEqual({ status: "failed", text: "Command aborted" });
  });

  it("keeps waiting in the foreground when no job can be made", async () => {
    vi.useFakeTimers();
    const { handOff, attempts } = fakeHandOff({ waiting: () => true, fail: true });
    const call = deferred<Result>();
    const tool = runHandingOff(handOff, build, undefined, undefined, callFor([], call.promise));
    await vi.advanceTimersByTimeAsync(HAND_OFF_AFTER_MS + 5_000);
    call.resolve(textToolResult("ok"));
    expect(textOf(await tool)).toBe("ok");
    expect(attempts()).toBe(1);
  });

  it("reports a failing command as a failed job", async () => {
    vi.useFakeTimers();
    const { handOff, jobs } = fakeHandOff({ waiting: () => true });
    const call = deferred<Result>();
    const tool = runHandingOff(handOff, { title: "部署", command: "./deploy.sh", machine: "office" }, undefined, undefined, callFor([], call.promise));
    await vi.advanceTimersByTimeAsync(HAND_OFF_AFTER_MS + 1_000);
    await tool;
    // ssh hands a non-zero exit back as a result, not an error.
    call.resolve(textToolResult("denied\nexit 1", { exitCode: 1 }));
    expect(await jobs[0]?.result).toEqual({ status: "failed", text: "denied\nexit 1", exitCode: 1 });
  });

  it("sends the output to the tool until the move, then the newest line to the job", async () => {
    vi.useFakeTimers();
    const { handOff, jobs } = fakeHandOff({ waiting: () => true });
    const call = deferred<Result>();
    let update: ((partial: Result) => void) | undefined;
    const shown: string[] = [];
    const tool = runHandingOff(handOff, build, undefined, (partial) => shown.push(textOf(partial)), async (_signal, onUpdate) => {
      update = onUpdate;
      return call.promise;
    });
    update?.(textToolResult("step 1"));
    await vi.advanceTimersByTimeAsync(HAND_OFF_AFTER_MS + 1_000);
    await tool;
    update?.(textToolResult("step 1\nstep 2\n"));
    update?.(textToolResult("step 1\nstep 2\n"));
    update?.(textToolResult("step 1\nstep 2\nstep 3"));
    expect(shown).toEqual(["step 1"]);
    expect(jobs[0]?.reports).toEqual(["step 2", "step 3"]);
    call.resolve(textToolResult("done"));
  });

  it("moves a command to the background at the limit even when nobody writes", async () => {
    vi.useFakeTimers();
    const { handOff, jobs } = fakeHandOff({ waiting: () => false });
    const call = deferred<Result>();
    const tool = runHandingOff(
      handOff,
      { title: "全量测试", command: "npm test" },
      undefined,
      undefined,
      callFor([], call.promise),
      HAND_OFF_LIMIT_MS,
    );
    await vi.advanceTimersByTimeAsync(HAND_OFF_AFTER_MS + 1_000);
    expect(jobs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(HAND_OFF_LIMIT_MS - HAND_OFF_AFTER_MS);
    const answer = textOf(await tool);
    expect(answer).toContain("超过两分钟");
    expect(answer).toContain("转到后台");
    expect(answer).toContain("任务 job-1");
    expect(answer).toContain("十分钟");
    expect(answer).toContain("叫醒你");
    expect(answer).toContain("不要重跑");
    expect(answer).not.toContain("用户发来");
    call.resolve(textToolResult("all passed\nexit 0", { exitCode: 0 }));
    expect(await jobs[0]?.result).toEqual({ status: "succeeded", text: "all passed\nexit 0", exitCode: 0 });
  });
});

describe("foregroundHandOff", () => {
  it("does not move anything while an approval card is open", () => {
    let card = true;
    const runtime = { awaitingApproval: () => card } as unknown as JobRuntime;
    const handOff = foregroundHandOff(runtime, "main", () => true);
    expect(handOff.ownerWaiting()).toBe(false);
    card = false;
    expect(handOff.ownerWaiting()).toBe(true);
  });

  it("records the command and the machine on the job it starts", async () => {
    const { runtime } = openRuntime();
    const job = await foregroundHandOff(runtime, "main", () => true).start(
      { title: "部署", command: "./deploy.sh", machine: "office" },
      async (): Promise<TaskResult> => ({ status: "succeeded", text: "ok" }),
    );
    expect(job).toMatchObject({ title: "部署", command: "./deploy.sh", machine: "office" });
  });

  it("after a restart, a moved command on a machine is not called a local process", async () => {
    const { db, dir, runtime } = openRuntime();
    const job = await foregroundHandOff(runtime, "main", () => true).start(
      { title: "部署", command: "./deploy.sh", machine: "office" },
      () => new Promise<TaskResult>(() => undefined),
    );
    const restarted = new JobRuntime({ repo: new JobsRepo(db), dataDir: dir, workspaceDir: dir });
    restarted.recoverAfterRestart();
    const note = await restarted.followUpText(restarted.get(job.id) as JobView);
    expect(note).toContain("没看到它结束");
    expect(note).not.toContain("进程多半已随服务重启结束");
  });
});

describe("bash hand-off with a real process", () => {
  it("keeps the same process running after the move, and its output reaches the job", async () => {
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dir = mkdtempSync(join(tmpdir(), "pibot-handoff-"));
    directories.push(dir);
    const runtime = new JobRuntime({ repo: new JobsRepo(db), dataDir: dir, workspaceDir: dir });
    const tools = createShellToolDefinitions({
      botId: "main",
      cwd: dir,
      startBackground: async () => "started",
      handOff: foregroundHandOff(runtime, "main", () => true),
    }) as unknown as Array<{
      name: string;
      execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }> }>;
    }>;
    const bash = tools.find((tool) => tool.name === "bash");
    // Skip the wait without faking the timers the process and pi depend on.
    const realNow = Date.now.bind(Date);
    let skipped = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skipped);
    const turn = new AbortController();
    const running = bash?.execute("call-1", { command: "printf 'start\\n'; sleep 2; printf 'done\\n'", title: "慢命令" }, turn.signal);
    skipped = HAND_OFF_AFTER_MS;
    const answer = await running;
    expect(textOf(answer ?? { content: [] })).toContain("转到后台");
    // A stop of the turn after the move must not kill the command.
    turn.abort();
    const [job] = runtime.list("main");
    expect(job?.title).toBe("慢命令");
    expect(job?.command).toBe("printf 'start\\n'; sleep 2; printf 'done\\n'");
    expect(job?.machine).toBeUndefined();
    for (let attempt = 0; attempt < 100 && runtime.get(job?.id ?? "")?.status === "running"; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    const ended = runtime.get(job?.id ?? "");
    expect(ended?.status).toBe("succeeded");
    const note = await runtime.followUpText(ended as JobView);
    expect(note).toContain("start");
    expect(note).toContain("done");
  }, 15_000);

  it("hands off a command without an explicit timeout at two minutes when nobody writes, and the job gets its output", async () => {
    const { dir, runtime } = openRuntime();
    const tools = createShellToolDefinitions({
      botId: "main",
      cwd: dir,
      startBackground: async () => "started",
      handOff: foregroundHandOff(runtime, "main", () => false),
    }) as unknown as Array<{
      name: string;
      execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }> }>;
    }>;
    const bash = tools.find((tool) => tool.name === "bash");
    const realNow = Date.now.bind(Date);
    let skipped = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skipped);
    const running = bash?.execute("call-1", { command: "printf 'start\\n'; sleep 2; printf 'done\\n'", title: "长命令" });
    skipped = 120_000;
    const answer = textOf((await running) ?? { content: [] });
    expect(answer).toContain("超过两分钟");
    expect(answer).toContain("转到后台");
    expect(answer).toContain("十分钟");
    const [job] = runtime.list("main");
    expect(job?.title).toBe("长命令");
    for (let attempt = 0; attempt < 100 && runtime.get(job?.id ?? "")?.status === "running"; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    const ended = runtime.get(job?.id ?? "");
    expect(ended?.status).toBe("succeeded");
    const note = await runtime.followUpText(ended as JobView);
    expect(note).toContain("start");
    expect(note).toContain("done");
  }, 15_000);

  it("keeps killing a command with an explicit timeout at its limit instead of handing it off", async () => {
    const { dir, runtime } = openRuntime();
    const tools = createShellToolDefinitions({
      botId: "main",
      cwd: dir,
      startBackground: async () => "started",
      handOff: foregroundHandOff(runtime, "main", () => false),
    }) as unknown as Array<{
      name: string;
      execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }> }>;
    }>;
    const bash = tools.find((tool) => tool.name === "bash");
    const realNow = Date.now.bind(Date);
    let skipped = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skipped);
    const running = bash!.execute("call-1", { command: "sleep 5", timeout: 1 });
    skipped = 120_000;
    await expect(running).rejects.toThrow(/timed out after 1 seconds/i);
    expect(runtime.list("main")).toEqual([]);
  }, 10_000);

  it("marks a moved foreground job as handedOff and enforces the per-bot shell cap", async () => {
    const { runtime } = openRuntime();
    const job = await foregroundHandOff(runtime, "main", () => true).start(
      { title: "部署", command: "./deploy.sh", machine: "office" },
      async (): Promise<TaskResult> => ({ status: "succeeded", text: "ok", exitCode: 0 }),
    );
    expect(job.handedOff).toBe(true);

    const gates: Array<() => void> = [];
    for (let i = 0; i < MAX_RUNNING_JOBS_PER_BOT; i += 1) {
      await runtime.startTask("cap-bot", "shell", `job-${i}`, () => new Promise<TaskResult>((resolve) => {
        gates.push(() => resolve({ status: "succeeded", text: "ok" }));
      }), { handedOff: true });
    }
    await expect(
      foregroundHandOff(runtime, "cap-bot", () => true).start(
        { title: "overflow", command: "echo hi" },
        async () => ({ status: "succeeded", text: "ok" }),
      ),
    ).rejects.toThrow(/已有 16 个后台任务在跑/);
    for (const release of gates) release();
  });

  it("streams ssh live chunks into JobRuntime progress and logs after hand-off", async () => {
    const { dir, runtime } = openRuntime();
    let emitChunk!: (chunk: Buffer) => void;
    let finishSsh!: () => void;
    const quietAlerts: string[] = [];
    const monitored = new JobRuntime({
      repo: runtime["repo"],
      dataDir: dir,
      workspaceDir: dir,
      quietMs: 80,
      onQuiet: (_job, text) => { quietAlerts.push(text); },
    });
    const sshTool = createSshTool({
      botId: "main",
      listHosts: () => [{ id: "box", name: "测试机", host: "10.0.0.2", port: 22, user: "dev", dir: "/work" }],
      ssh: {
        run: async (_id, _command, _cwd, _timeoutSec, _signal, onData) => {
          emitChunk = (chunk) => onData?.(chunk);
          await new Promise<void>((resolve) => { finishSsh = resolve; });
          return { output: Buffer.from("step 1\nstep 2\n"), exitCode: 0, timedOut: false };
        },
      },
      handOff: foregroundHandOff(monitored, "main", () => true),
    });
    const realNow = Date.now.bind(Date);
    let skipped = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skipped);
    type Context = Parameters<typeof sshTool.execute>[4];
    const running = sshTool.execute("c1", { host: "box", command: "make deploy", title: "远端部署" }, undefined, undefined, undefined as unknown as Context);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    skipped = HAND_OFF_AFTER_MS;
    const answer = await running;
    expect(textOf(answer)).toContain("转到后台");
    const [job] = monitored.list("main");
    expect(job?.handedOff).toBe(true);
    skipped = 0;
    emitChunk(Buffer.from("step 1\n"));
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    emitChunk(Buffer.from("step 2\n"));
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    expect(quietAlerts).toEqual([]);
    expect(await monitored.log(job!.id)).toContain("step 2");
    finishSsh();
    for (let attempt = 0; attempt < 50 && monitored.get(job!.id)?.status === "running"; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    expect(monitored.get(job!.id)?.status).toBe("succeeded");
  });

  it("does not count bash approval wait time toward the two-minute hand-off timer", async () => {
    const { dir, runtime } = openRuntime();
    let approve!: () => void;
    const tools = createShellToolDefinitions({
      botId: "main",
      cwd: dir,
      approvalGate: {
        ensure: () => new Promise<void>((resolve) => { approve = resolve; }),
      } as unknown as ApprovalGate,
      startBackground: async () => "started",
      handOff: foregroundHandOff(runtime, "main", () => false),
    }) as unknown as Array<{
      name: string;
      execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }> }>;
    }>;
    const bash = tools.find((tool) => tool.name === "bash")!;
    const realNow = Date.now.bind(Date);
    let skipped = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skipped);
    const pending = bash.execute("c1", { command: "echo approved-ok", title: "需确认命令" });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    // Owner takes 3 minutes to approve; after approval the command finishes quickly in foreground.
    skipped = HAND_OFF_LIMIT_MS + 60_000;
    approve();
    const result = await pending;
    expect(textOf(result)).toContain("approved-ok");
    expect(textOf(result)).not.toContain("转到后台");
    expect(runtime.list("main")).toEqual([]);
  });

  it("uses the 600s hard limit for bound-machine ssh commands only when hand-off is available and timeout is omitted", async () => {
    const { runtime } = openRuntime();
    const seen: Array<number | undefined> = [];
    const operations: BashOperations = {
      exec: async (_command, _cwd, execution) => {
        seen.push(execution.timeout);
        return { exitCode: 0 };
      },
    };
    const ssh = {
      readOperations: () => ({ readFile: async () => Buffer.alloc(0), access: async () => undefined }),
      writeOperations: () => ({ mkdir: async () => undefined, writeFile: async () => undefined }),
      editOperations: () => ({ access: async () => undefined, readFile: async () => Buffer.alloc(0), writeFile: async () => undefined }),
      bashOperations: () => operations,
    } as unknown as SshManager;
    const execFor = (withHandOff: boolean, params: Record<string, unknown>) => {
      const tools = createShellToolDefinitions({
        botId: "main",
        cwd: "/work",
        machine: { id: "box", name: "测试机", dir: "/work", ssh },
        ...(withHandOff ? { startBackground: async () => "started", handOff: foregroundHandOff(runtime, "main", () => false) } : {}),
      }) as unknown as Array<{
        name: string;
        execute: (id: string, params: unknown) => Promise<unknown>;
      }>;
      return tools.find((tool) => tool.name === "bash")!.execute("c1", params);
    };
    await execFor(true, { command: "echo hi" });
    await execFor(true, { command: "echo hi", timeout: 45 });
    await execFor(false, { command: "echo hi" });
    expect(seen).toEqual([600, 45, 120]);
  });
});
