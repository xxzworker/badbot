import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JOB_QUIET_MAX_NUDGES, JOB_QUIET_MS, JobRuntime, agentStep, outputStep, quietNote } from "./runtime.js";
import { APPROVAL_DENIED_ERROR, ApprovalGate } from "../exec/gate.js";
import { ApprovalsRepo } from "../store/approvals-repo.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { migrate } from "../store/migrations.js";
import { openDb } from "../store/db.js";
import { closeQuietly } from "../store/test-helpers.js";
import { REDACTED_PRIVATE_KEY } from "../remote/output.js";
import { jobEndLines } from "../follow-up.js";
import { JOB_DONE_DELIVERY_HINT } from "../wakeup-format.js";

const databases: DatabaseSync[] = [];
const directories: string[] = [];

function makeRuntime(
  onFinished?: () => void,
  approvalGate?: ApprovalGate,
  onUpdate?: (job: import("@pibot/protocol").JobView) => void,
): JobRuntime {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db);
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-jobs-"));
  directories.push(dataDir);
  return new JobRuntime({
    repo: new JobsRepo(db),
    dataDir,
    workspaceDir: dataDir,
    ...(onFinished !== undefined ? { onFinished } : {}),
    ...(approvalGate !== undefined ? { approvalGate } : {}),
    ...(onUpdate !== undefined ? { onUpdate } : {}),
  });
}

async function waitForDone(runtime: JobRuntime, id: string): Promise<NonNullable<ReturnType<JobRuntime["get"]>>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = runtime.get(id);
    if (job !== undefined && job.status !== "running") return job;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not finish");
}

afterEach(() => {
  vi.useRealTimers();
  for (const db of databases.splice(0)) closeQuietly(db);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("quiet defaults", () => {
  it("looks after 5 quiet minutes, tells the user first, and asks to check the artifact", () => {
    expect(JOB_QUIET_MS).toBe(5 * 60_000);
    const note = quietNote({ id: "j1", title: "写手册" }, 5);
    expect(note).toContain("最后输出在 5 分钟前");
    expect(note).toContain("产物");
    expect(note.indexOf("告诉用户")).toBeLessThan(note.indexOf("check_job"));
  });
});

describe("JobRuntime", () => {
  it("redacts private keys from local job logs and progress", async () => {
    const runtime = makeRuntime();
    const job = await runtime.start("main", "printf '%s\\n' 'before' '-----BEGIN RSA PRIVATE KEY-----' 'SYNTHETIC_KEY_MATERIAL' '-----END RSA PRIVATE KEY-----' 'after'", "检查");
    await waitForDone(runtime, job.id);
    expect(readFileSync(runtime.logPath(job.id) ?? "", "utf8")).toBe(`before\n${REDACTED_PRIVATE_KEY}\nafter\n`);
    expect(JSON.stringify(runtime.recentSteps(job.id))).not.toContain("SYNTHETIC_KEY_MATERIAL");
  });

  it("redacts private keys from task progress and results before persistence", async () => {
    const runtime = makeRuntime();
    const key = "-----BEGIN RSA PRIVATE KEY-----\nSYNTHETIC_KEY_MATERIAL\n-----END RSA PRIVATE KEY-----";
    const job = await runtime.startTask("main", "agent", "检查", async (_signal, report) => {
      for (const line of key.split("\n")) report(line);
      return { status: "succeeded", text: key };
    });
    await waitForDone(runtime, job.id);
    const persisted = readFileSync(runtime.logPath(job.id) ?? "", "utf8");
    expect(persisted).toContain(REDACTED_PRIVATE_KEY);
    expect(persisted).not.toContain("SYNTHETIC_KEY_MATERIAL");
    expect(JSON.stringify(runtime.recentSteps(job.id))).not.toContain("SYNTHETIC_KEY_MATERIAL");
  });

  it("runs a short shell command, stores output, and emits one completion", async () => {
    let finished = 0;
    const runtime = makeRuntime(() => {
      finished += 1;
    });
    const command = `${process.execPath} -e \"console.log('done')\"`;
    const started = await runtime.start("main", command, "测试任务");
    expect(started.command).toBe(command);
    const done = await waitForDone(runtime, started.id);
    expect(done.status).toBe("succeeded");
    expect(done.command).toBe(command);
    expect(await runtime.log(started.id)).toContain("done");
    expect(finished).toBe(1);
  });

  it("keeps older running jobs in the list after newer jobs fill the recent window", () => {
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-jobs-list-"));
    directories.push(dataDir);
    const repo = new JobsRepo(db);
    repo.create({ id: "old-running", botId: "main", kind: "shell", title: "长任务", spec: {}, startedAt: 1 });
    for (let index = 0; index < 50; index += 1) {
      repo.create({
        id: `done-${String(index)}`,
        botId: "main",
        kind: "shell",
        title: "已完成",
        status: "succeeded",
        spec: {},
        startedAt: 100 + index,
        endedAt: 200 + index,
      });
    }
    const runtime = new JobRuntime({ repo, dataDir, workspaceDir: dataDir });
    const listed = runtime.list("main");
    expect(listed).toHaveLength(51);
    expect(listed.some((job) => job.id === "old-running")).toBe(true);
  });

  it("marks a running process cancelled when stopped", async () => {
    const runtime = makeRuntime();
    const started = await runtime.start("main", `${process.execPath} -e \"setTimeout(() => {}, 5000)\"`, "停止任务");
    expect(runtime.stop(started.id)).toBe(true);
    const done = await waitForDone(runtime, started.id);
    expect(done.status).toBe("cancelled");
  });

  it("tells the bot why a job was stopped, without breaking the end line", async () => {
    const runtime = makeRuntime();
    const started = await runtime.start("main", `${process.execPath} -e \"setTimeout(() => {}, 5000)\"`, "盯日志");
    expect(runtime.stop(started.id, "由主人手动停止，不要重启")).toBe(true);
    const text = await runtime.followUpText(await waitForDone(runtime, started.id));
    expect(text).toContain("结束（已取消，由主人手动停止，不要重启，");
    expect(jobEndLines(text)).toEqual(["后台任务「盯日志」已取消（用时 1 分钟）"]);
  });

  it("keeps the room id so the result can land back in the group chat", async () => {
    const runtime = makeRuntime();
    const started = await runtime.start(
      "main",
      `${process.execPath} -e \"console.log('ok')\"`,
      "群聊任务",
      { roomId: "team" },
    );
    expect(started.roomId).toBe("team");
    const done = await waitForDone(runtime, started.id);
    expect(done.roomId).toBe("team");
    expect(runtime.get(started.id)?.roomId).toBe("team");
  });

  it("checks approval before creating or spawning a dangerous job", async () => {
    const events: string[] = [];
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-jobs-"));
    directories.push(dataDir);
    const approvalGate = new ApprovalGate({
      repo: new ApprovalsRepo(db),
      security: () => ({ approvalMode: "dangerous", dangerousCommands: ["rm -rf"], approvalTimeoutSec: 10 }),
      onEvent: (event) => {
        if (event.type === "approval.request") events.push(event.approvalId);
      },
    });
    const runtime = new JobRuntime({
      repo: new JobsRepo(db),
      dataDir,
      workspaceDir: dataDir,
      approvalGate,
    });
    const pending = runtime.start("main", "rm -rf ./tmp-demo", "危险任务");
    for (let attempt = 0; attempt < 20 && events.length === 0; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
    expect(events).toHaveLength(1);
    expect(approvalGate.resolve(events[0] ?? "", "deny")).toBe(true);
    await expect(pending).rejects.toThrow(APPROVAL_DENIED_ERROR);
    expect(runtime.list("main")).toEqual([]);
  });

  it("formats a routine job as a silent-allowed follow-up", async () => {
    const runtime = makeRuntime();
    const job = await runtime.startTask(
      "main",
      "agent",
      "定时任务：巡检",
      async () => ({ status: "succeeded", text: "没有新情况" }),
      { routine: true },
    );
    expect(job.command).toBeUndefined();
    const done = await waitForDone(runtime, job.id);
    expect(done.command).toBeUndefined();
    const text = await runtime.followUpText(done);
    expect(text).toContain("[JOB:routine]");
    expect(text).toContain("结束（完成）");
    expect(text).toContain("没有新情况");
    expect(text).toContain("用户没在等");
    expect(text).not.toContain("[JOB:done]");
  });

  it("keeps the opening of a long helper answer in the follow-up", async () => {
    const runtime = makeRuntime();
    const job = await runtime.startTask("main", "agent", "调研", async () => ({
      status: "succeeded",
      text: `结论：可以\n${"细节".repeat(3_000)}`,
    }));
    const done = await waitForDone(runtime, job.id);
    const text = await runtime.followUpText(done);
    expect(text).toMatch(/^\[JOB:done\] 调研 结束（成功，用时 \d+ 分钟）\n任务 [^\n]+ · 完整日志 [^\n]+\n结论：可以/);
    expect(text).toContain("…（已截断，全文见日志）");
    expect(text.endsWith(JOB_DONE_DELIVERY_HINT)).toBe(true);
  });

  it("shows one-line progress of a running helper and clears it when done", async () => {
    const seen: Array<string | undefined> = [];
    const runtime = makeRuntime(undefined, undefined, (job) => seen.push(job.progress));
    let release: (() => void) | undefined;
    const job = await runtime.startTask("main", "agent", "调研", async (_signal, report) => {
      report("正在使用 bash");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { status: "succeeded", text: "结论" };
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(seen).toContain("正在使用 bash");
    expect(runtime.get(job.id)?.progress).toBe("正在使用 bash");
    release?.();
    const done = await waitForDone(runtime, job.id);
    expect(done.status).toBe("succeeded");
    expect(done.progress).toBeUndefined();
  });

  it("drops a late helper result after the stop grace period ended the job", async () => {
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-jobs-"));
    directories.push(dataDir);
    const finished: string[] = [];
    const runtime = new JobRuntime({
      repo: new JobsRepo(db), dataDir, workspaceDir: dataDir, stopGraceMs: 1,
      onFinished: (job) => { finished.push(job.id); },
    });
    let release: () => void = () => undefined;
    const job = await runtime.startTask("main", "agent", "不会及时停止", async (_signal, report) => {
      report("最后一个已知步骤");
      await new Promise<void>((resolve) => { release = resolve; });
      return { status: "succeeded", text: "迟到的结果" };
    });
    expect(runtime.stop(job.id)).toBe(true);
    expect((await waitForDone(runtime, job.id)).status).toBe("cancelled");
    const before = await runtime.log(job.id);

    release();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(await runtime.log(job.id)).toBe(before);
    expect(finished).toEqual([job.id]);
  });

  it("nudges a silent job up to the cap, and never a job that keeps printing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-jobs-"));
    directories.push(dataDir);
    const notes: Array<{ title: string; text: string }> = [];
    const runtime = new JobRuntime({
      repo: new JobsRepo(db),
      dataDir,
      workspaceDir: dataDir,
      quietMs: 300,
      now: () => Date.now(),
      onQuiet: (job, text) => {
        notes.push({ title: job.title, text });
      },
    });
    let endSilent!: (result: { status: "succeeded"; text: string }) => void;
    const stuck = await runtime.startTask(
      "main",
      "agent",
      "没动静",
      () =>
        new Promise((resolve) => {
          endSilent = resolve;
        }),
    );
    const busy = await runtime.startTask("main", "agent", "一直在输出", async (signal, report) => {
      while (!signal.aborted) {
        report("tick");
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      return { status: "succeeded", text: "ok" };
    });
    await vi.advanceTimersByTimeAsync(299);
    expect(notes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    // 5 quiet minutes: the first look, and only that one.
    expect(notes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(599);
    expect(notes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    // 15 quiet minutes: the second look.
    expect(notes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(899);
    expect(notes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    // 30 quiet minutes: the last look; a job that keeps printing never gets one.
    expect(notes.map((note) => note.title)).toEqual(Array<string>(JOB_QUIET_MAX_NUDGES).fill("没动静"));
    expect(notes[0]?.text).toMatch(/^\[JOB:quiet\] 没动静（.+）已经 1 分钟没有新输出，仍在运行。/);
    await vi.advanceTimersByTimeAsync(1200);
    expect(notes).toHaveLength(JOB_QUIET_MAX_NUDGES);
    endSilent({ status: "succeeded", text: "ok" });
    runtime.stop(busy.id);
    await vi.advanceTimersByTimeAsync(50);
    vi.useRealTimers();
    await Promise.all([waitForDone(runtime, stuck.id), waitForDone(runtime, busy.id)]);
  });

  it("keeps watching past the cap, so a job that talks again and then stalls gets a new look", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-jobs-"));
    directories.push(dataDir);
    const notes: string[] = [];
    const runtime = new JobRuntime({
      repo: new JobsRepo(db),
      dataDir,
      workspaceDir: dataDir,
      quietMs: 300,
      now: () => Date.now(),
      onQuiet: (_job, text) => {
        notes.push(text);
      },
    });
    let say!: (text: string) => void;
    let end!: (result: { status: "succeeded"; text: string }) => void;
    const job = await runtime.startTask(
      "main",
      "agent",
      "时断时续",
      (_signal, report) =>
        new Promise((resolve) => {
          say = report;
          end = resolve;
        }),
    );
    // 5, 15 and 30 quiet minutes, then a silence longer than the last spacing.
    await vi.advanceTimersByTimeAsync(3000);
    expect(notes).toHaveLength(JOB_QUIET_MAX_NUDGES);
    await vi.advanceTimersByTimeAsync(100);
    say("又有输出了");
    await vi.advanceTimersByTimeAsync(299);
    expect(notes).toHaveLength(JOB_QUIET_MAX_NUDGES);
    await vi.advanceTimersByTimeAsync(1);
    // The fresh output cleared the debt: the next silence starts over at the first look.
    expect(notes).toHaveLength(JOB_QUIET_MAX_NUDGES + 1);
    end({ status: "succeeded", text: "ok" });
    vi.useRealTimers();
    await waitForDone(runtime, job.id);
  });

  it("reads Claude Code's newest step from its stream-json output", () => {
    const event = (content: unknown[]): string => JSON.stringify({ type: "assistant", message: { content } });
    expect(agentStep("plain build output\n")).toBeUndefined();
    expect(agentStep('{"type":"result","result":"done"}\n')).toBeUndefined();
    expect(agentStep(`${event([{ type: "tool_use", name: "Edit", input: { file_path: "/w/src/app.ts" } }])}\n`)).toBe("改 app.ts");
    expect(agentStep(`${event([{ type: "tool_use", name: "Read", input: { file_path: "/w/a.ts" } }])}\n${event([{ type: "tool_use", name: "Bash", input: { command: "pnpm test\nmore" } }])}\n{"type":"user"`)).toBe("运行 pnpm test");
    expect(agentStep(`${event([{ type: "text", text: "Now the tests.\nDetails" }])}\n`)).toBe("Now the tests.");
    expect(agentStep(`${event([{ type: "tool_use", name: "WebSearch", input: {} }])}\n`)).toBe("使用 WebSearch");
    expect(outputStep("plain output")).toBe("plain output");
    expect(outputStep('{"type":"user","message":{"content":[]}}')).toBeUndefined();
  });

  it("shows a coding agent's latest step as the progress line of its shell job", async () => {
    const seen: Array<string | undefined> = [];
    const runtime = makeRuntime(undefined, undefined, (job) => seen.push(job.progress));
    const script = join(mkdtempSync(join(tmpdir(), "pibot-agent-")), "agent.mjs");
    directories.push(join(script, ".."));
    const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/w/app.ts" } }] } });
    writeFileSync(script, `console.log(${JSON.stringify(line)}); setTimeout(() => {}, 5000);`);
    const job = await runtime.start("main", `${process.execPath} ${script}`, "Claude fix");
    for (let attempt = 0; attempt < 100 && runtime.get(job.id)?.progress === undefined; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    expect(runtime.get(job.id)?.progress).toBe("改 app.ts");
    runtime.stop(job.id);
    const done = await waitForDone(runtime, job.id);
    expect(done.progress).toBeUndefined();
    expect(seen.filter((progress) => progress === "改 app.ts")).toHaveLength(1);
  });

  it("logs a helper's progress while it runs, then adds the answer after a result marker", async () => {
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-jobs-"));
    directories.push(dataDir);
    const runtime: JobRuntime = new JobRuntime({
      repo: new JobsRepo(db),
      dataDir,
      workspaceDir: dataDir,
    });
    let step: ((text: string) => void) | undefined;
    let release: (() => void) | undefined;
    const job = await runtime.startTask(
      "main",
      "agent",
      "调研竞品",
      async (_signal, report) => {
        step = report;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { status: "succeeded", text: "结论：A 最便宜" };
      },
    );
    step?.("正在使用 web_search");
    step?.("找到 3 家竞品，接着比价格\n第二行细节");
    expect(await runtime.log(job.id)).toBe("正在使用 web_search\n找到 3 家竞品，接着比价格\n第二行细节");
    expect(runtime.get(job.id)?.progress).toBe("找到 3 家竞品，接着比价格");
    release?.();
    const done = await waitForDone(runtime, job.id);
    expect(await runtime.log(job.id)).toBe("正在使用 web_search\n找到 3 家竞品，接着比价格\n第二行细节\n[pibot:result]\n结论：A 最便宜");
    // The note leads with the answer, not the steps, and ends with the delivery hint.
    const followUp = await runtime.followUpText(done);
    expect(followUp).toMatch(
      new RegExp(`^\\[JOB:done\\] 调研竞品 结束（成功，用时 \\d+ 分钟）\\n任务 [^\\n]+\\n结论：A 最便宜\\n${JOB_DONE_DELIVERY_HINT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    );
    // The end line is what the chat shows; the delivery hint belongs to the bot's prompt, not to it.
    const [endLine] = jobEndLines(followUp);
    expect(endLine).toContain("结论：A 最便宜");
    expect(endLine).not.toContain(JOB_DONE_DELIVERY_HINT);
  });

  it("keeps the newest actions and the log path for check_job", async () => {
    const runtime = makeRuntime();
    const job = await runtime.startTask("main", "agent", "调研", async (_signal, report) => {
      for (const step of ["一", "二", "三", "四", "五", "六"]) report(step);
      return { status: "succeeded", text: "结论" };
    });
    const done = await waitForDone(runtime, job.id);
    expect(runtime.recentSteps(job.id)).toEqual(["二", "三", "四", "五", "六"]);
    const path = runtime.logPath(job.id);
    expect(path).toBeDefined();
    expect(await runtime.log(job.id)).toBe("一\n二\n三\n四\n五\n六\n[pibot:result]\n结论");
    expect(runtime.liveStats(job.id)).toBeUndefined();
    expect(done.status).toBe("succeeded");
  });

  it("reports a quiet running job through liveStats", async () => {
    const runtime = makeRuntime();
    const job = await runtime.start("main", `${process.execPath} -e "setTimeout(() => {}, 5000)"`, "长任务");
    for (let attempt = 0; attempt < 100 && runtime.liveStats(job.id) === undefined; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    const stats = runtime.liveStats(job.id);
    expect(stats?.startedAt).toBe(job.startedAt);
    expect(stats?.lastOutputAt).toBeGreaterThan(0);
    expect(stats?.logBytes).toBeGreaterThanOrEqual(0);
    runtime.stop(job.id);
    await waitForDone(runtime, job.id);
  });

  it("keeps a background helper's room id so the result lands in the group chat", async () => {
    const runtime = makeRuntime();
    const job = await runtime.startTask("main", "agent", "调研", async () => ({
      status: "succeeded",
      text: "结论",
    }), { roomId: "team" });
    expect(job.roomId).toBe("team");
    const done = await waitForDone(runtime, job.id);
    expect(done.roomId).toBe("team");
  });

  it("logs an onFinished throw and turns it into a system-line callback", async () => {
    const errors: string[] = [];
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-jobs-"));
    directories.push(dataDir);
    const runtime = new JobRuntime({
      repo: new JobsRepo(db),
      dataDir,
      workspaceDir: dataDir,
      onFinished: () => {
        throw new Error("boom");
      },
      onError: (_job, error) => {
        errors.push(error instanceof Error ? error.message : String(error));
      },
    });
    const job = await runtime.startTask("main", "agent", "调研", async () => ({
      status: "succeeded",
      text: "结论",
    }));
    await waitForDone(runtime, job.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual(["boom"]);
  });
});

