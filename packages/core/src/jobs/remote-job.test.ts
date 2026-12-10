import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { JobView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { migrate } from "../store/migrations.js";
import { closeQuietly } from "../store/test-helpers.js";
import { parseRemotePoll } from "./remote-job.js";
import { JobRuntime, type JobMachine } from "./runtime.js";
import { REDACTED_PRIVATE_KEY } from "../remote/output.js";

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

/** A "remote machine" that runs each SSH command in a local sh with its own HOME. */
function fakeMachine(home: string, options: { down?: () => boolean } = {}): JobMachine & { calls: string[] } {
  const calls: string[] = [];
  return {
    id: "box",
    name: "测试机",
    dir: home,
    calls,
    ssh: {
      exec: async (_id, command) => {
        calls.push(command);
        if (options.down?.() === true) throw new Error("连接超时");
        return await new Promise((resolve) => {
          execFile("sh", ["-c", command], { env: { ...process.env, HOME: home }, encoding: "buffer" }, (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
            resolve({ stdout, stderr, exitCode: code });
          });
        });
      },
    },
  };
}

function makeRuntime(db: DatabaseSync, dataDir: string, machine: JobMachine, finished: JobView[] = []): JobRuntime {
  return new JobRuntime({
    repo: new JobsRepo(db),
    dataDir,
    workspaceDir: dataDir,
    remotePollMs: 40,
    getMachine: (botId) => (botId === "remote-bot" ? machine : undefined),
    findMachine: (key) => (key === machine.id || key === machine.name ? machine : undefined),
    onFinished: (job) => {
      finished.push(job);
    },
  });
}

function freshDb(): DatabaseSync {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db);
  return db;
}

async function until(predicate: () => boolean, label: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("remote jobs", () => {
  it("replays redacted output safely after restarting in the middle of a PEM block", async () => {
    const home = tempDir("pibot-redacted-restart-home-");
    const dataDir = tempDir("pibot-redacted-restart-data-");
    const db = freshDb();
    let firstAlive = true;
    const first = makeRuntime(db, dataDir, fakeMachine(home, { down: () => !firstAlive }));
    const job = await first.start("remote-bot", "printf '%s\\n' 'before' '-----BEGIN PRIVATE KEY-----'; sleep 0.5; printf '%s\\n' 'SYNTHETIC_KEY' '-----END PRIVATE KEY-----' 'after'", "检查");
    await until(() => readFileSync(first.logPath(job.id) ?? "", "utf8").includes("before"), "first output");
    firstAlive = false;
    const finished: JobView[] = [];
    const second = makeRuntime(db, dataDir, fakeMachine(home), finished);
    expect(second.recoverAfterRestart()).toBe(0);
    await until(() => finished.length === 1, "replayed completion");
    expect(await second.log(job.id)).toBe(`before\n${REDACTED_PRIVATE_KEY}\nafter`);
    expect(readFileSync(second.logPath(job.id) ?? "", "utf8")).not.toContain("SYNTHETIC_KEY");
  });

  it("redacts PEM blocks split across polls before persisting logs or progress", async () => {
    const chunks = ["before\n-----BE", "GIN OPENSSH PRIVATE KEY-----\nSYNTHETIC_", "KEY_MATERIAL\n-----END OP", "ENSSH PRIVATE KEY-----\nafter\n"];
    let offset = 0;
    let poll = 0;
    const machine: JobMachine = {
      id: "box", name: "测试机", dir: "/work",
      ssh: { exec: async (_id, command) => {
        if (!command.includes("__PIBOT_POLL__")) return { stdout: Buffer.from("__PIBOT_STARTED__"), stderr: Buffer.alloc(0), exitCode: 0 };
        const data = chunks[poll++] ?? "";
        offset += Buffer.byteLength(data);
        const done = poll >= chunks.length;
        return { stdout: Buffer.from(`__PIBOT_POLL__ ${done ? "0 0" : "1 -"} ${offset}\n${data}`), stderr: Buffer.alloc(0), exitCode: 0 };
      } },
    };
    const finished: JobView[] = [];
    const runtime = makeRuntime(freshDb(), tempDir("pibot-redacted-job-"), machine, finished);
    const job = await runtime.start("remote-bot", "inspect", "检查");
    await until(() => finished.length === 1, "redacted completion");
    const persisted = readFileSync(runtime.logPath(job.id) ?? "", "utf8");
    expect(persisted).toBe(`before\n${REDACTED_PRIVATE_KEY}\nafter\n`);
    expect(await runtime.followUpText(finished[0]!)).not.toContain("SYNTHETIC_");
    expect(JSON.stringify(runtime.recentSteps(job.id))).not.toContain("SYNTHETIC_");
  });

  it("runs detached on the machine and reports the real exit code and full log", async () => {
    const home = tempDir("pibot-remote-home-");
    const machine = fakeMachine(home);
    const finished: JobView[] = [];
    const runtime = makeRuntime(freshDb(), tempDir("pibot-remote-data-"), machine, finished);
    const job = await runtime.start("remote-bot", "echo 第一行; sleep 0.3; echo \"it's done\"; exit 7", "远程任务");
    expect(job.machine).toBe("测试机");
    await until(() => finished.length === 1, "finish");
    expect(finished[0]).toMatchObject({ status: "failed" });
    expect(await runtime.log(job.id)).toBe("第一行\nit's done");
    expect(await runtime.followUpText(finished[0] as JobView)).toContain("退出码 7");
    await until(() => !existsSync(join(home, ".pibot", "jobs", job.id)), "remote cleanup");
  });

  it("runs the job on the machine's login PATH, where the owner's own tools are", async () => {
    const home = tempDir("pibot-remote-home-");
    const bin = tempDir("pibot-remote-bin-");
    writeFileSync(join(bin, "owner-tool"), "#!/bin/sh\necho found it\n", { mode: 0o755 });
    const machine = fakeMachine(home);
    machine.ssh.withLoginPath = async (_id, command) => `PATH='${bin}':"$PATH"; export PATH; ${command}`;
    const finished: JobView[] = [];
    const runtime = makeRuntime(freshDb(), tempDir("pibot-remote-data-"), machine, finished);
    const job = await runtime.start("remote-bot", "owner-tool", "用主人的工具");
    await until(() => finished.length === 1, "finish");
    expect(finished[0]).toMatchObject({ status: "succeeded" });
    expect(await runtime.log(job.id)).toBe("found it");
  });

  it("keeps the job through a dropped connection and catches up afterwards", async () => {
    const home = tempDir("pibot-remote-home-");
    let down = false;
    const machine = fakeMachine(home, { down: () => down });
    const finished: JobView[] = [];
    const runtime = makeRuntime(freshDb(), tempDir("pibot-remote-data-"), machine, finished);
    const job = await runtime.start("remote-bot", "echo start; sleep 0.4; echo end; exit 0", "断线任务");
    down = true;
    await until(() => runtime.get(job.id)?.progress?.includes("连不上") === true, "outage shown");
    // The line says how long it has been unreachable, not just that it is retrying.
    expect(runtime.get(job.id)?.progress).toMatch(/^连不上 .+，已重试 1 分钟$/);
    await new Promise((resolve) => setTimeout(resolve, 600));
    // The command ended while unreachable; nothing is decided until the machine answers.
    expect(runtime.get(job.id)?.status).toBe("running");
    down = false;
    await until(() => finished.length === 1, "finish after reconnect");
    expect(finished[0]).toMatchObject({ status: "succeeded" });
    expect(runtime.get(job.id)?.progress).toBeUndefined();
    expect(await runtime.log(job.id)).toBe("start\nend");
  });

  it("picks a remote job up again after a pibot restart", async () => {
    const home = tempDir("pibot-remote-home-");
    const dataDir = tempDir("pibot-remote-data-");
    const db = freshDb();
    let firstAlive = true;
    const first = makeRuntime(db, dataDir, fakeMachine(home, { down: () => !firstAlive }));
    const job = await first.start("remote-bot", "echo before; sleep 0.4; echo after; exit 3", "重启任务");
    await until(() => (readFileSync(join(dataDir, "jobs", `${job.id}.log`), "utf8")).includes("before"), "first output");
    firstAlive = false; // the old process is gone: it never polls again
    const finished: JobView[] = [];
    const second = makeRuntime(db, dataDir, fakeMachine(home), finished);
    expect(second.recoverAfterRestart()).toBe(0);
    await until(() => finished.length === 1, "finish after restart");
    expect(finished[0]).toMatchObject({ status: "failed" });
    expect(await second.followUpText(finished[0] as JobView)).toContain("退出码 3");
    expect(await second.log(job.id)).toBe("before\nafter");
  });

  it("stops the remote process on stop_job", async () => {
    const home = tempDir("pibot-remote-home-");
    const finished: JobView[] = [];
    const runtime = makeRuntime(freshDb(), tempDir("pibot-remote-data-"), fakeMachine(home), finished);
    const marker = `sleep 3${String(process.pid % 1000)}.5`;
    const job = await runtime.start("remote-bot", `echo up; ${marker}; echo never`, "停止任务");
    await until(() => readFileSync(join(home, ".pibot", "jobs", job.id, "log"), "utf8").includes("up"), "running");
    expect(runtime.stop(job.id)).toBe(true);
    await until(() => finished.length === 1, "cancel");
    expect(finished[0]).toMatchObject({ status: "cancelled" });
    expect(await runtime.log(job.id)).not.toContain("never");
    // Nothing of the job is left running on the machine.
    const left = await new Promise<string>((resolve) => {
      execFile("pgrep", ["-f", marker], (_error, stdout) => resolve(String(stdout).trim()));
    });
    expect(left).toBe("");
  });

  it("runs on another machine by host, and refuses unknown hosts or a broken directory", async () => {
    const home = tempDir("pibot-remote-home-");
    const machine = fakeMachine(home);
    const finished: JobView[] = [];
    const runtime = makeRuntime(freshDb(), tempDir("pibot-remote-data-"), machine, finished);
    const job = await runtime.start("local-bot", "echo hi", "指定电脑", { host: "测试机" });
    expect(job.machine).toBe("测试机");
    await until(() => finished.length === 1, "finish");
    await expect(runtime.start("local-bot", "echo hi", "无此电脑", { host: "nope" })).rejects.toThrow("没有这台电脑：nope");
    const broken = { ...machine, dir: join(home, "missing") };
    const other = makeRuntime(freshDb(), tempDir("pibot-remote-data-"), broken);
    await expect(other.start("remote-bot", "echo hi", "坏目录")).rejects.toThrow("没能在 测试机 上启动");
    expect(other.list("remote-bot")).toMatchObject([{ status: "failed", machine: "测试机" }]);
  });

  it("parses a poll answer after login noise and rejects anything else", () => {
    const parsed = parseRemotePoll(Buffer.from("welcome!\n__PIBOT_POLL__ 0 5 12\nbytes"));
    expect(parsed).toMatchObject({ alive: false, exitCode: 5, size: 12 });
    expect(parsed?.data.toString()).toBe("bytes");
    expect(parseRemotePoll(Buffer.from("__PIBOT_POLL__ 1 - 0\n"))).toMatchObject({ alive: true, size: 0 });
    expect(parseRemotePoll(Buffer.from("garbage"))).toBeUndefined();
  });
});
