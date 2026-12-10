import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { JobView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { migrate } from "../store/migrations.js";
import { closeQuietly } from "../store/test-helpers.js";
import { JobLog, readTail } from "./job-log.js";
import { REMOTE_JOB_STARTED } from "./remote-job.js";
import { JOB_DONE_DELIVERY_HINT } from "../wakeup-format.js";
import { JOB_RESULT_MARKER, JobRuntime, type JobMachine, type JobRuntimeOptions } from "./runtime.js";

const databases: DatabaseSync[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) closeQuietly(db);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function freshDb(): DatabaseSync {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db);
  return db;
}

function runtimeFor(db: DatabaseSync, dataDir: string, options: Partial<JobRuntimeOptions> = {}): JobRuntime {
  return new JobRuntime({ repo: new JobsRepo(db), dataDir, workspaceDir: dataDir, ...options });
}

function logHas(dataDir: string, id: string, text: string): boolean {
  const path = join(dataDir, "jobs", `${id}.log`);
  return existsSync(path) && readFileSync(path, "utf8").includes(text);
}

async function until(predicate: () => boolean, label: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A "remote machine" that runs each SSH command in a local sh with its own HOME. */
function fakeMachine(
  home: string,
  options: { down?: () => boolean; loseLaunchAnswer?: boolean } = {},
): JobMachine {
  return {
    id: "box",
    name: "测试机",
    dir: home,
    ssh: {
      exec: async (_id, command) => {
        if (options.down?.() === true) throw new Error("连接超时");
        const result = await new Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number | null }>((resolve) => {
          execFile("sh", ["-c", command], { env: { ...process.env, HOME: home }, encoding: "buffer" }, (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
            resolve({ stdout, stderr, exitCode: code });
          });
        });
        // The command ran, but its answer never came back (a timeout, a dropped connection).
        if (options.loseLaunchAnswer === true && command.includes(REMOTE_JOB_STARTED)) throw new Error("命令 30 秒没有结束");
        return result;
      },
    },
  };
}

describe("a local job ends when its command does", () => {
  it("is not kept running by a process the command left in the background", async () => {
    const dataDir = tempDir("pibot-life-");
    const finished: JobView[] = [];
    const runtime = runtimeFor(freshDb(), dataDir, { onFinished: (job) => void finished.push(job) });
    // `sleep` inherits the output pipe and holds it for 6 s after the shell is gone.
    const job = await runtime.start("b1", "sleep 6 & echo started", "起服务");
    const began = Date.now();
    await until(() => finished.length === 1, "finish", 5000);
    expect(Date.now() - began).toBeLessThan(5000);
    expect(finished[0]).toMatchObject({ status: "succeeded" });
    expect(await runtime.log(job.id)).toContain("started");
    expect(await runtime.log(job.id)).toContain("BadBot 不再跟踪它");
  });

  it("kills a stopped command that ignores TERM", async () => {
    const dataDir = tempDir("pibot-life-");
    const finished: JobView[] = [];
    const runtime = runtimeFor(freshDb(), dataDir, { stopGraceMs: 200, onFinished: (job) => void finished.push(job) });
    const job = await runtime.start("b1", "trap '' TERM; echo ready; while true; do sleep 0.1; done", "倔强任务");
    await until(() => logHas(dataDir, job.id, "ready"), "ready");
    expect(runtime.stop(job.id)).toBe(true);
    await until(() => finished.length === 1, "stopped", 3000);
    expect(finished[0]).toMatchObject({ status: "cancelled" });
  });
});

describe("a result is delivered once, even across a restart", () => {
  it("delivers a result the previous process never handed over, and only once", async () => {
    const db = freshDb();
    const dataDir = tempDir("pibot-life-");
    // The first process ends the job but cannot hand the result over (or dies while trying).
    const first = runtimeFor(db, dataDir, { onFinished: () => false });
    const job = await first.start("b1", "echo 结果", "构建");
    await until(() => first.get(job.id)?.status === "succeeded", "finish");

    const delivered: string[] = [];
    const second = runtimeFor(db, dataDir, {
      onFinished: async (view) => {
        delivered.push(await second.followUpText(view));
      },
    });
    second.recoverAfterRestart();
    expect(await second.redeliverPending()).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("[JOB:done] 构建 结束（成功");
    expect(delivered[0]).toContain(`任务 ${job.id}`);
    expect(await second.redeliverPending()).toBe(0);
  });

  it("tells the bot what it can about a job a restart cut off", async () => {
    const db = freshDb();
    const dataDir = tempDir("pibot-life-");
    const first = runtimeFor(db, dataDir);
    const job = await first.start("b1", "echo 第一步完成; sleep 3", "部署");
    await until(() => logHas(dataDir, job.id, "第一步"), "output");

    const notes: string[] = [];
    const second = runtimeFor(db, dataDir, {
      onFinished: async (view) => {
        notes.push(await second.followUpText(view));
      },
    });
    expect(second.recoverAfterRestart()).toBe(1);
    await second.redeliverPending();
    const note = notes[0] ?? "";
    expect(note.split("\n")[0]).toBe("[JOB:unknown] 部署 状态未知（服务重启时仍在运行）");
    expect(note).toContain(`任务 ${job.id}`);
    expect(note).toContain("完整日志");
    expect(note).toContain("有副作用的命令不要直接重跑");
    expect(note).toContain("日志末尾：\n第一步完成");
    // The old process's command is still here in a test; end it before the database closes.
    first.stop(job.id);
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
});

describe("what the result note carries", () => {
  it("brings what follows the result marker from its start, not the tail of the log", async () => {
    const dataDir = tempDir("pibot-life-");
    const finished: JobView[] = [];
    const runtime = runtimeFor(freshDb(), dataDir, { onFinished: (job) => void finished.push(job) });
    // A coding agent's event stream, then its answer: the answer's opening is the conclusion.
    const command = `printf '{"type":"assistant"}\\n%.0s' $(seq 1 50); echo '${JOB_RESULT_MARKER}'; echo 结论：全部测试通过; seq 1 3000`;
    await runtime.start("b1", command, "编程助手");
    await until(() => finished.length === 1, "finish");
    const note = await runtime.followUpText(finished[0] as JobView);
    const lines = note.split("\n");
    expect(lines[0]).toMatch(/^\[JOB:done\] 编程助手 结束（成功/);
    expect(lines[1]).toMatch(/^任务 \S+ · 完整日志 /);
    expect(lines[2]).toBe("结论：全部测试通过");
    expect(note).toContain("…（已截断，全文见日志）");
    expect(note.endsWith(JOB_DONE_DELIVERY_HINT)).toBe(true);
  });

  it("keeps a routine that had nothing to say from waking its bot", async () => {
    const db = freshDb();
    const dataDir = tempDir("pibot-life-");
    let woken = 0;
    const runtime = runtimeFor(db, dataDir, { onFinished: () => void (woken += 1) });
    const job = await runtime.startTask("b1", "agent", "定时任务：盯价格", async () => ({ status: "succeeded", text: "NO_REPLY" }), {
      routine: true,
      timerId: "timer-1",
    });
    await until(() => new JobsRepo(db).get(job.id)?.deliveredAt !== null, "recorded");
    expect(woken).toBe(0);

    const spoke = await runtime.startTask("b1", "agent", "定时任务：盯价格", async () => ({ status: "succeeded", text: "降价了：99 元" }), {
      routine: true,
      timerId: "timer-1",
    });
    await until(() => woken === 1, "woken");
    const note = await runtime.followUpText(runtime.get(spoke.id) as JobView);
    expect(note.split("\n")[1]).toMatch(/^任务 \S+ · 定时任务 timer-1 · 完整日志 /);
  });
});

describe("logs stay bounded", () => {
  it("keeps the start and the end of a log past its cap", async () => {
    const dataDir = tempDir("pibot-life-");
    const finished: JobView[] = [];
    const runtime = runtimeFor(freshDb(), dataDir, { logMaxBytes: 2000, onFinished: (job) => void finished.push(job) });
    const job = await runtime.start("b1", "echo BEGIN; seq 1 20000; echo END", "刷屏");
    await until(() => finished.length === 1, "finish");
    const path = join(dataDir, "jobs", `${job.id}.log`);
    const text = readFileSync(path, "utf8");
    expect(text.startsWith("BEGIN\n")).toBe(true);
    expect(text).toContain("中间省略了");
    expect(text.trimEnd().endsWith("END")).toBe(true);
    expect(statSync(path).size).toBeLessThan(300 * 1024);
  });

  it("keeps the start of a first chunk bigger than the cap", async () => {
    const path = join(tempDir("pibot-life-"), "one.log");
    const log = new JobLog(path, 10);
    log.write(Buffer.from("BEGIN\nmiddle\nEND\n"));
    await log.close();
    const text = readFileSync(path, "utf8");
    expect(text.startsWith("BEGIN\nmidd")).toBe(true);
    expect(text).toContain("中间省略了");
    expect(text.trimEnd().endsWith("END")).toBe(true);
  });

  it("reads only the end of a big log", async () => {
    const dir = tempDir("pibot-life-");
    const path = join(dir, "big.log");
    writeFileSync(path, `${"x".repeat(100)}\n`.repeat(50_000) + "最后一行\n");
    const tail = await readTail(path, 1000);
    expect(tail.length).toBeLessThanOrEqual(1000);
    expect(tail.startsWith("x")).toBe(true);
    expect(tail.trimEnd().endsWith("最后一行")).toBe(true);
  });
});

describe("remote jobs that cannot be followed", () => {
  it("gives a machine that stays unreachable up as unknown, saying why", async () => {
    const home = tempDir("pibot-life-home-");
    let down = false;
    const machine = fakeMachine(home, { down: () => down });
    const finished: JobView[] = [];
    const runtime = runtimeFor(freshDb(), tempDir("pibot-life-"), {
      remotePollMs: 30,
      remoteGiveUpMs: 300,
      getMachine: () => machine,
      onFinished: (job) => void finished.push(job),
    });
    await runtime.start("b1", "sleep 2", "远程长任务");
    down = true;
    await until(() => finished.length === 1, "given up");
    expect(finished[0]).toMatchObject({ status: "unknown" });
    const note = await runtime.followUpText(finished[0] as JobView);
    expect(note.split("\n")[0]).toBe("[JOB:unknown] 远程长任务 状态未知（连不上 测试机 超过 1 小时，任务可能还在它上面运行）");
    expect(note).toContain("在 测试机");
  });

  it("follows a command whose launch answer was lost instead of calling it failed", async () => {
    const home = tempDir("pibot-life-home-");
    const machine = fakeMachine(home, { loseLaunchAnswer: true });
    const finished: JobView[] = [];
    const runtime = runtimeFor(freshDb(), tempDir("pibot-life-"), {
      remotePollMs: 30,
      getMachine: () => machine,
      onFinished: (job) => void finished.push(job),
    });
    const job = await runtime.start("b1", "echo 只跑一次", "部署");
    await until(() => finished.length === 1, "finish");
    expect(finished[0]).toMatchObject({ status: "succeeded" });
    expect(await runtime.log(job.id)).toBe("只跑一次");
  });
});

describe("runtime redelivery backoff", () => {
  it("retries failed deliveries in-process without duplicating onError, and stops on dispose", async () => {
    const db = freshDb();
    const dataDir = tempDir("pibot-life-");
    let attempts = 0;
    const errors: unknown[] = [];
    const runtime = runtimeFor(db, dataDir, {
      redeliverDelaysMs: [20, 40],
      onFinished: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient failure");
        return true;
      },
      onError: (_job, error) => {
        errors.push(error);
      },
    });
    const job = await runtime.start("b1", "echo ok", "重试投递");
    await until(() => attempts >= 2, "runtime redelivery");
    expect(attempts).toBe(2);
    expect(errors).toHaveLength(1);
    expect(new JobsRepo(db).get(job.id)?.deliveredAt).not.toBeNull();
    runtime.dispose();

    // Disposed runtime cancels pending retries cleanly.
    const db2 = freshDb();
    let attempts2 = 0;
    const runtime2 = runtimeFor(db2, tempDir("pibot-life-"), {
      redeliverDelaysMs: [80],
      onFinished: async () => {
        attempts2 += 1;
        return false;
      },
    });
    await runtime2.start("b1", "echo ok", "取消重试");
    await until(() => attempts2 === 1, "first attempt");
    runtime2.dispose();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(attempts2).toBe(1);
  });
});
