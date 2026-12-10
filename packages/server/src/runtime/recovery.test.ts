import * as core from "@pibot/core";
import type { JobView } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxRepoLike } from "../contracts.js";
import type { PibotServer } from "../server.js";
import type { AssemblyRuntime } from "./assembly.js";
import { createRecovery, type RecoveryDependencies } from "./recovery.js";
import type { JobsRuntime } from "./jobs.js";
import type { StorageRuntime } from "./storage.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function job(botId: string, title: string): JobView {
  return { id: `${botId}-${title}`, botId, kind: "agent", title, status: "unknown", startedAt: 1 };
}

function recoveryParts() {
  const mcp = {
    catalogFingerprint: vi.fn(() => "one"),
    startAll: vi.fn(async () => undefined),
  };
  const mcpRebuild = { run: vi.fn(async () => undefined) };
  const bots = { list: vi.fn(() => [
    { id: "mcp", capabilities: { mcp: true } },
    { id: "plain", capabilities: { mcp: false } },
  ]) };
  const storage = { store: { bots } } as unknown as StorageRuntime;
  const assembly = {
    asks: { recoverAfterRestart: vi.fn(async () => undefined) },
    mcp,
    mcpRebuild,
  } as unknown as AssemblyRuntime;
  const jobRuntime = {
    redeliverPending: vi.fn(async () => 0),
    pruneLogs: vi.fn(async () => 0),
  };
  const jobs = { jobRuntime } as unknown as JobsRuntime;
  const inboxRepo = {
    pruneSettled: vi.fn(),
  } as unknown as InboxRepoLike;
  const deps = { core, storage, jobs, assembly, inboxRepo } as unknown as RecoveryDependencies;
  return { deps, mcp, mcpRebuild, bots, inboxRepo, assembly, jobRuntime };
}

describe("createRecovery", () => {
  it("logs a failed catalog rebuild and retries the same fingerprint", async () => {
    const { deps, mcp, mcpRebuild, bots } = recoveryParts();
    bots.list.mockReturnValue([
      { id: "one", capabilities: { mcp: true } },
      { id: "two", capabilities: { mcp: true } },
    ]);
    const rebuildBot = vi.fn(async (_id: string) => undefined).mockRejectedValueOnce(new Error("retry me"));
    const error = vi.fn();
    createRecovery(deps).configureMcpRebuild({ rebuildBot, app: { log: { error } } } as unknown as PibotServer);
    mcp.catalogFingerprint.mockReturnValue("changed");
    await expect(mcpRebuild.run()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
    await mcpRebuild.run();
    expect(rebuildBot.mock.calls.map(([id]) => id)).toEqual(["one", "two", "one", "two"]);
    await mcpRebuild.run();
    expect(rebuildBot).toHaveBeenCalledTimes(4);
  });

  it("automatically retries a failed catalog rebuild and cancels retries on stop", async () => {
    vi.useFakeTimers();
    const { deps, mcp, mcpRebuild } = recoveryParts();
    const rebuildBot = vi.fn(async (_id: string) => undefined).mockRejectedValueOnce(new Error("retry me"));
    const runtime = createRecovery(deps);
    runtime.configureMcpRebuild({ rebuildBot, app: { log: { error: vi.fn() } } } as unknown as PibotServer);
    mcp.catalogFingerprint.mockReturnValue("two");
    await mcpRebuild.run();
    await vi.advanceTimersByTimeAsync(1000);
    expect(rebuildBot).toHaveBeenCalledTimes(2);
    rebuildBot.mockRejectedValue(new Error("still unavailable"));
    mcp.catalogFingerprint.mockReturnValue("three");
    await mcpRebuild.run();
    runtime.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rebuildBot).toHaveBeenCalledTimes(3);
  });

  it("serializes catalog rebuilds and catches up to changes arriving during a rebuild", async () => {
    const { deps, mcp, mcpRebuild } = recoveryParts();
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const rebuildBot = vi.fn(async (_id: string): Promise<void> => undefined).mockImplementationOnce(() => blocked);
    createRecovery(deps).configureMcpRebuild({ rebuildBot } as unknown as PibotServer);
    mcp.catalogFingerprint.mockReturnValue("two");
    const first = mcpRebuild.run();
    await Promise.resolve();
    mcp.catalogFingerprint.mockReturnValue("three");
    const second = mcpRebuild.run();
    expect(rebuildBot).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(rebuildBot).toHaveBeenCalledTimes(2);
    await mcpRebuild.run();
    expect(rebuildBot).toHaveBeenCalledTimes(2);
  });

  it("rebuilds only MCP-enabled bots when the catalog fingerprint changes", async () => {
    // Protects MCP tool catalogs from stale sessions while avoiding needless rebuilds.
    const { deps, mcp, mcpRebuild, bots } = recoveryParts();
    const rebuilt: string[] = [];
    const runtime = createRecovery(deps);
    runtime.configureMcpRebuild({ rebuildBot: async (botId: string) => { rebuilt.push(botId); } } as unknown as PibotServer);
    await mcpRebuild.run();
    expect(rebuilt).toEqual([]);
    mcp.catalogFingerprint.mockReturnValue("two");
    await mcpRebuild.run();
    expect(rebuilt).toEqual(["mcp"]);
    expect(bots.list).toHaveBeenCalled();
  });

  it("broadcasts unknown jobs, replays the inbox and delivers the results a restart left owed", async () => {
    // Protects crash recovery from losing a job's result: every ended job whose note never reached
    // its bot (unknown ones included) is delivered even while an inbox replay waits on its owner.
    const { deps, inboxRepo, jobRuntime } = recoveryParts();
    const broadcasts: unknown[] = [];
    const order: string[] = [];
    const recoverInbox = vi.fn(() => {
      order.push("inbox");
      return new Promise<void>(() => undefined);
    });
    jobRuntime.redeliverPending.mockImplementation(async () => {
      order.push("jobs");
      return 2;
    });
    const server = {
      broadcast: (event: unknown) => { broadcasts.push(event); },
      recoverInbox,
      app: { log: { error: vi.fn() } },
    } as unknown as PibotServer;
    const runtime = createRecovery(deps);
    const unknown = [job("a", "one"), job("a", "two")];
    runtime.reconcile(server, unknown);
    await vi.waitFor(() => expect(order).toEqual(["inbox", "jobs"]));
    expect(broadcasts).toEqual(unknown.map((item) => ({ type: "job.update", job: item })));
    expect(inboxRepo.pruneSettled).toHaveBeenCalledWith(expect.any(Number));
    expect(jobRuntime.pruneLogs).toHaveBeenCalledOnce();
  });

  it("starts MCP and logs a rejected startup without leaking the rejection", async () => {
    // Protects server startup from an optional MCP process failure becoming an unhandled rejection.
    const { deps, mcp } = recoveryParts();
    const error = new Error("MCP unavailable");
    mcp.startAll.mockRejectedValue(error);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    createRecovery(deps).startMcp();
    await Promise.resolve();
    expect(logged).toHaveBeenCalledWith("mcp startup failed", error);
  });
});
