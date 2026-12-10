import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@pibot/core";
import { expect, it, vi } from "vitest";
import type { ServerConfig } from "../config.js";
import { createUnattendedGuard } from "../unattended.js";
import { createAssembly, type AssemblyRuntime } from "./assembly.js";
import { createHelpers } from "./helpers.js";
import { createJobs } from "./jobs.js";
import { createStorage } from "./storage.js";

it("applies the shared daily unattended budget to scheduled routines", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-assembly-budget-"));
  vi.stubEnv("PIBOT_WORKSPACE", join(dataDir, "workspace"));
  const config: ServerConfig = {
    port: 0, host: "127.0.0.1", dataDir, busyMode: "steer", bots: [],
    trustProxy: false, trustedProxies: [], sessionIdleMinutes: 0,
    contextBudgetTokens: 0, cacheRetention: "short", localLogin: false,
  };
  const storage = createStorage({ core, config, fakeModelEnabled: false, allowPrivateFetch: false });
  let assembly: AssemblyRuntime | undefined;
  try {
    const jobs = createJobs({
      core, storage, emit: () => undefined,
      getPool: () => {
        if (assembly === undefined) throw new Error("assembly not ready");
        return assembly.pool;
      },
      getRooms: () => assembly?.getRooms(),
    });
    const helpers = createHelpers({ core, storage, store: storage.store, approvalGate: jobs.approvalGate, jobRuntime: jobs.jobRuntime, config, fakeModelEnabled: false, allowPrivateFetch: false });
    const unattended = createUnattendedGuard({ limit: () => 1, now: Date.now, onLimit: () => undefined });
    assembly = createAssembly({ core, storage, jobs, helpers, store: storage.store, emitRef: { emit: () => undefined }, unattended, runLog: { info: () => undefined } });
    const runRoutine = vi.fn(async () => undefined);
    assembly.startRoutineJobRef.current = runRoutine;
    const added = await assembly.scheduler.add({ botId: "main", when: "10m", repeat: "1m", note: "检查服务器" });
    if (!added.ok) throw new Error(added.error);
    const fire = async (): Promise<void> => {
      storage.db.prepare("UPDATE timers SET due_at = ? WHERE id = ?").run(Date.now() - 1000, added.timer.id);
      await assembly?.scheduler.tick();
    };
    await fire();
    expect(runRoutine).toHaveBeenCalledTimes(1);
    await fire();
    expect(runRoutine).toHaveBeenCalledTimes(1);
    expect((await assembly.scheduler.get(added.timer.id))?.status).toBe("pending");
  } finally {
    assembly?.scheduler.stop();
    await assembly?.pool.disposeAll();
    await assembly?.mcp.stopAll();
    await assembly?.browserScreen.stop();
    await storage.ssh.close();
    storage.db.close();
    storage.instanceLock.release();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
