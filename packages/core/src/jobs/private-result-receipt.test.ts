import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiBotSession, type BotSession } from "../bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "../fake-provider.js";
import { jobResultIdsOf } from "../message-identity.js";
import { archiveDir, sessionFilePath } from "../paths.js";
import { openDb } from "../store/db.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { migrate } from "../store/migrations.js";
import { textToolResult } from "../tools/result.js";
import { hasPrivateResultReceipt } from "./private-result-receipt.js";
import { JobRuntime } from "./runtime.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function deferred() {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-result-receipt-"));
  const database = join(dataDir, "pibot.db");
  let db = openDb(database);
  migrate(db);
  let repo = new JobsRepo(db);
  const sessions: BotSession[] = [];
  registerFakeProvider();
  cleanups.push(async () => {
    for (const session of sessions) await session.dispose();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    dataDir,
    get repo() { return repo; },
    add(id = "j1", spec: Record<string, unknown> = {}) {
      repo.create({ id, botId: "main", kind: "agent", title: "同样的结果", status: "succeeded", spec, endedAt: Date.now() });
    },
    async session(options: Partial<Parameters<typeof createPiBotSession>[0]> = {}) {
      const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo", ...options });
      sessions.push(session);
      return session;
    },
    async restart() {
      for (const session of sessions.splice(0)) await session.dispose();
      db.close();
      db = openDb(database);
      repo = new JobsRepo(db);
    },
    runtime(onFinished: NonNullable<ConstructorParameters<typeof JobRuntime>[0]["onFinished"]>) {
      return new JobRuntime({ repo, dataDir, workspaceDir: dataDir, onFinished });
    },
  };
}

describe("private result consumption receipts", () => {
  it.each([
    { name: "answer", response: fauxAssistantMessage("已完成"), consumed: true },
    { name: "silent routine completion", response: fauxAssistantMessage("NO_REPLY"), consumed: true },
    { name: "empty completion", response: fauxAssistantMessage(""), consumed: true },
    { name: "output limit", response: fauxAssistantMessage("一部分结果", { stopReason: "length" }), consumed: true },
    { name: "empty provider failure", response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 invalid request" }), consumed: false },
    { name: "empty interruption", response: fauxAssistantMessage("", { stopReason: "aborted" }), consumed: false },
    { name: "partial interrupted answer", response: fauxAssistantMessage("已经处理", { stopReason: "aborted" }), consumed: true },
    { name: "partial failed answer", response: fauxAssistantMessage("已经处理", { stopReason: "error", errorMessage: "400 invalid request" }), consumed: true },
  ])("reconciles $name before the SQLite receipt", async ({ response, consumed }) => {
    const f = await fixture();
    f.add("j1", { routine: true });
    const session = await f.session();
    setFakeProviderResponses([response]);
    await session.followUp("[JOB:routine] 检查完成，有新结果", undefined, undefined, undefined, "j1").catch(() => undefined);
    expect(f.repo.get("j1")?.deliveredAt).toBeNull();
    expect(hasPrivateResultReceipt(f.dataDir, "main", "j1")).toBe(consumed);
    await f.restart();
    const next = await f.session();
    setFakeProviderResponses([fauxAssistantMessage("重试完成")]);
    const deliver = vi.fn(async (job: { id: string }) => {
      await next.followUp("[JOB:routine] 检查完成，有新结果", undefined, undefined, undefined, job.id);
    });
    await f.runtime(deliver).redeliverPending();
    expect(deliver).toHaveBeenCalledTimes(consumed ? 0 : 1);
    expect(f.repo.get("j1")?.deliveredAt).not.toBeNull();
    await f.restart();
    await f.runtime(deliver).redeliverPending();
    expect(deliver).toHaveBeenCalledTimes(consumed ? 0 : 1);
  });

  it.each([false, true])("retains every merged identity across restart (failed batch: %s)", async (failed) => {
    const f = await fixture();
    f.add("j1");
    f.add("j2", { routine: true });
    const session = await f.session();
    const started = deferred();
    const release = deferred();
    setFakeProviderResponses([
      async () => { started.resolve(); await release.promise; return fauxAssistantMessage("已派出"); },
      failed ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 invalid request" }) : fauxAssistantMessage("两个任务都完成了"),
    ]);
    const owner = session.prompt("派出两个任务");
    await started.promise;
    const results = Promise.allSettled([
      session.followUp("[JOB:done] 同样的结果", undefined, undefined, undefined, "j1"),
      session.followUp("[JOB:routine] 同样的结果", undefined, undefined, undefined, "j2"),
    ]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.resolve();
    await owner;
    const outcomes = await results;
    expect(outcomes.map((outcome) => outcome.status)).toEqual(failed ? ["rejected", "rejected"] : ["fulfilled", "fulfilled"]);
    const entries = parseSessionEntries(readFileSync(sessionFilePath(f.dataDir, "main"), "utf8"));
    const merged = entries.find((entry) => entry.type === "message" && entry.message.role === "user" && jobResultIdsOf(entry.message).length === 2);
    expect(merged).toBeDefined();
    for (const id of ["j1", "j2"]) expect(hasPrivateResultReceipt(f.dataDir, "main", id)).toBe(!failed);
    await f.restart();
    const next = await f.session();
    setFakeProviderResponses([fauxAssistantMessage("一完成"), fauxAssistantMessage("二完成")]);
    const deliver = vi.fn(async (job: { id: string }) => {
      await next.followUp("[JOB:done] 同样的结果", undefined, undefined, undefined, job.id);
    });
    await f.runtime(deliver).redeliverPending();
    expect(deliver).toHaveBeenCalledTimes(failed ? 2 : 0);
    expect(f.repo.listUndelivered(0)).toEqual([]);
  });

  it.each(["tool call", "tool result"] as const)("does not repeat a side effect after a crash at the %s", async (boundary) => {
    const f = await fixture();
    f.add();
    const toolStarted = deferred();
    const releaseTool = deferred();
    const modelStarted = deferred();
    const releaseModel = deferred();
    let effects = 0;
    const tool = defineTool({
      name: "record_effect", label: "记录", description: "离线测试", parameters: Type.Object({}),
      async execute() {
        effects += 1;
        toolStarted.resolve();
        await releaseTool.promise;
        return textToolResult("已记录");
      },
    });
    const session = await f.session({ tools: [tool] });
    setFakeProviderResponses([
      fauxAssistantMessage([fauxToolCall("record_effect", {})], { stopReason: "toolUse" }),
      async () => { modelStarted.resolve(); await releaseModel.promise; return fauxAssistantMessage("完成"); },
    ]);
    const running = session.followUp("[JOB:done] 记录结果", undefined, undefined, undefined, "j1");
    await toolStarted.promise;
    if (boundary === "tool result") {
      releaseTool.resolve();
      await modelStarted.promise;
    }
    const file = sessionFilePath(f.dataDir, "main");
    const crashSnapshot = readFileSync(file, "utf8");
    expect(hasPrivateResultReceipt(f.dataDir, "main", "j1")).toBe(true);
    releaseTool.resolve();
    releaseModel.resolve();
    await running;
    await f.restart();
    // Restore exactly the bytes that existed at the simulated process exit.
    writeFileSync(file, crashSnapshot);
    const next = await f.session({ tools: [tool] });
    const deliver = vi.fn(async () => { await next.followUp("[JOB:done] 记录结果", undefined, undefined, undefined, "j1"); });
    await f.runtime(deliver).redeliverPending();
    expect(deliver).not.toHaveBeenCalled();
    expect(effects).toBe(1);
    expect(f.repo.get("j1")?.deliveredAt).not.toBeNull();
  });

  it("carries the identity through a primary model failure to its fallback", async () => {
    const f = await fixture();
    f.add();
    const session = await f.session({ fallbackModel: "fake/fallback" });
    setFakeProviderResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" }),
      fauxAssistantMessage("备用模型完成了"),
    ]);
    await session.followUp("[JOB:done] 完成", undefined, undefined, undefined, "j1");
    await f.restart();
    const deliver = vi.fn();
    await f.runtime(deliver).redeliverPending();
    expect(deliver).not.toHaveBeenCalled();
    expect(f.repo.get("j1")?.deliveredAt).not.toBeNull();
  });

  it("keeps a persisted input owed when interrupted before any model output", async () => {
    const f = await fixture();
    f.add();
    const session = await f.session();
    const started = deferred();
    const release = deferred();
    setFakeProviderResponses([async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("", { stopReason: "aborted" });
    }]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = f.runtime(async () => {
      await session.followUp("[JOB:done] 结果", undefined, undefined, undefined, "j1");
    }).redeliverPending();
    await started.promise;
    const file = sessionFilePath(f.dataDir, "main");
    const snapshot = readFileSync(file, "utf8");
    try {
      expect(parseSessionEntries(snapshot).some((entry) => entry.type === "message" && entry.message.role === "user" && jobResultIdsOf(entry.message).includes("j1"))).toBe(true);
      expect(hasPrivateResultReceipt(f.dataDir, "main", "j1")).toBe(false);
      expect(f.repo.get("j1")?.deliveredAt).toBeNull();
    } finally {
      release.resolve();
      await first;
    }
    // A resolved pi prompt with only an aborted, empty response must not acknowledge the job.
    expect(f.repo.get("j1")?.deliveredAt).toBeNull();
    await f.restart();
    writeFileSync(file, snapshot);
    const next = await f.session();
    setFakeProviderResponses([fauxAssistantMessage("重启后完成")]);
    const deliver = vi.fn(async () => { await next.followUp("[JOB:done] 结果", undefined, undefined, undefined, "j1"); });
    await f.runtime(deliver).redeliverPending();
    expect(deliver).toHaveBeenCalledOnce();
    expect(f.repo.get("j1")?.deliveredAt).not.toBeNull();
  });

  it("acknowledges a silent routine child without prompting the parent", async () => {
    const f = await fixture();
    f.add("j1", { routine: true, timerId: "timer-1" });
    const logPath = join(f.dataDir, "routine.log");
    writeFileSync(logPath, "[pibot:result]\nNO_REPLY");
    f.repo.update("j1", { logPath });
    const deliver = vi.fn();
    await f.runtime(deliver).redeliverPending();
    expect(deliver).not.toHaveBeenCalled();
    expect(f.repo.get("j1")?.deliveredAt).not.toBeNull();
    await f.restart();
    await f.runtime(deliver).redeliverPending();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("uses identity across archive/reset, unrelated identical text, and a torn tail", async () => {
    const f = await fixture();
    f.add("j1");
    f.add("j2");
    const session = await f.session();
    setFakeProviderResponses([fauxAssistantMessage("相同答案")]);
    await session.followUp("[JOB:done] 相同结果", undefined, undefined, undefined, "j1");
    await f.restart();
    const archive = archiveDir(f.dataDir);
    mkdirSync(archive);
    renameSync(sessionFilePath(f.dataDir, "main"), join(archive, "main-123.jsonl"));
    appendFileSync(join(archive, "main-123.jsonl"), '{"type":"message"');
    const next = await f.session();
    setFakeProviderResponses([fauxAssistantMessage("相同答案")]);
    const deliver = vi.fn(async (job: { id: string }) => {
      await next.followUp("[JOB:done] 相同结果", undefined, undefined, undefined, job.id);
    });
    await f.runtime(deliver).redeliverPending();
    expect(deliver.mock.calls.map(([job]) => job.id)).toEqual(["j2"]);
    expect(f.repo.listUndelivered(0)).toEqual([]);
  });

  it("does not treat an old transcript with identical result text as a receipt", async () => {
    const f = await fixture();
    f.add();
    const session = await f.session();
    setFakeProviderResponses([fauxAssistantMessage("已完成"), fauxAssistantMessage("已完成")]);
    await session.followUp("[JOB:done] 同样的结果");
    const deliver = vi.fn(async () => { await session.followUp("[JOB:done] 同样的结果", undefined, undefined, undefined, "j1"); });
    await f.runtime(deliver).redeliverPending();
    expect(deliver).toHaveBeenCalledOnce();
    expect(f.repo.get("j1")?.deliveredAt).not.toBeNull();
  });
});

describe("redelivery after a restart", () => {
  it("does not hold one bot's results behind another bot's unfinished reply", async () => {
    const f = await fixture();
    f.repo.create({ id: "a", botId: "main", kind: "agent", title: "甲", status: "succeeded", spec: {}, endedAt: Date.now() - 1000 });
    f.repo.create({ id: "b", botId: "other", kind: "agent", title: "乙", status: "succeeded", spec: {}, endedAt: Date.now() });
    const delivered: string[] = [];
    const deliver = vi.fn(async (job: { id: string; botId: string }) => {
      delivered.push(job.id);
      // main's reply waits on an approval card that nobody answers
      if (job.botId === "main") await new Promise<void>(() => undefined);
    });
    void f.runtime(deliver).redeliverPending();
    await vi.waitFor(() => expect(delivered).toEqual(["a", "b"]));
  });
});
