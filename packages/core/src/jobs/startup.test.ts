import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "../store/db.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { migrate } from "../store/migrations.js";
import { JobRuntime } from "./runtime.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, writeFile: vi.fn(original.writeFile) };
});

it("does not leave a running task behind when its log cannot be initialized", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pibot-job-startup-"));
  const db = openDb(":memory:");
  migrate(db);
  const runtime = new JobRuntime({ repo: new JobsRepo(db), dataDir: dir, workspaceDir: dir });
  const run = vi.fn(async () => ({ status: "succeeded" as const, text: "done" }));
  vi.mocked(writeFile).mockRejectedValueOnce(new Error("ENOSPC: disk full"));
  try {
    await expect(runtime.startTask("main", "agent", "任务", run)).rejects.toThrow("ENOSPC");
    expect(run).not.toHaveBeenCalled();
    expect(runtime.list("main")).toEqual([]);
    expect(runtime.activeJobs("main")).toBe(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not contact SSH when a remote job's local log cannot be initialized", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pibot-job-startup-"));
  const db = openDb(":memory:");
  migrate(db);
  const exec = vi.fn(async () => ({ stdout: Buffer.from("__PIBOT_STARTED__"), stderr: Buffer.alloc(0), exitCode: 0 }));
  const runtime = new JobRuntime({
    repo: new JobsRepo(db), dataDir: dir, workspaceDir: dir,
    getMachine: () => ({ id: "box", name: "测试机", dir, ssh: { exec } }),
  });
  vi.mocked(writeFile).mockRejectedValueOnce(new Error("ENOSPC: disk full"));
  try {
    await expect(runtime.start("main", "deploy once", "部署")).rejects.toThrow("ENOSPC");
    expect(exec).not.toHaveBeenCalled();
    expect(runtime.list("main")).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
