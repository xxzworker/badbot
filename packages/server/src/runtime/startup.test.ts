import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import * as core from "@pibot/core";
import type { ServerConfig } from "../config.js";
import { createStorage } from "./storage.js";
import * as storageModule from "./storage.js";
import * as assemblyModule from "./assembly.js";
import { startServer } from "./startup.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function config(): ServerConfig {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-startup-cleanup-"));
  dirs.push(dataDir);
  vi.stubEnv("PIBOT_WORKSPACE", join(dataDir, "workspace"));
  vi.stubEnv("PIBOT_FAKE_MODEL", "1");
  vi.stubEnv("PIBOT_BROWSER_SCREEN", "0");
  return { port: 0, host: "127.0.0.1", dataDir, busyMode: "steer", bots: [],
    trustProxy: false, trustedProxies: [], sessionIdleMinutes: 0,
    contextBudgetTokens: 0, cacheRetention: "short", localLogin: true,
  };
}

it.each(["backupBeforeMigrations", "assertIntegrity", "migrate", "createPublicFetch", "registerFakeProvider"] as const)(
  "releases storage ownership when %s fails", (stage) => {
    const settings = config();
    let opened: ReturnType<typeof core.openDb> | undefined;
    const error = new Error(`injected ${stage} failure`);
    const runtimeCore = { ...core,
      openDb: (path: string) => { opened = core.openDb(path); return opened; },
      [stage]: () => { throw error; },
    };
    try {
      expect(() => createStorage({ core: runtimeCore, config: settings, fakeModelEnabled: true, allowPrivateFetch: false })).toThrow(error);
      expect(opened?.isOpen ?? false).toBe(false);
      expect(existsSync(join(settings.dataDir, "pibot.lock"))).toBe(false);
    } finally {
      // The original implementation leaks these; keep a failed regression isolated.
      if (opened?.isOpen) opened.close();
    }
  },
);

it("rolls back a listen failure and permits another in-process start on the same data directory", async () => {
  const settings = config();
  const occupied = createServer();
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const address = occupied.address();
  if (address === null || typeof address === "string") throw new Error("missing test port");
  try {
    await expect(startServer({ config: { ...settings, port: address.port }, handleSignals: false })).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(existsSync(join(settings.dataDir, "pibot.lock"))).toBe(false);
    const server = await startServer({ config: settings, handleSignals: false, onReady: () => undefined });
    await server.close();
    expect(existsSync(join(settings.dataDir, "pibot.lock"))).toBe(false);
  } finally {
    await new Promise<void>((resolve, reject) => occupied.close((error) => error === undefined ? resolve() : reject(error)));
  }
});

it("rolls back an onReady failure after listening and removes installed signal and rejection handlers on close", async () => {
  const settings = config();
  const signals = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const beforeRejections = process.listeners("unhandledRejection");
  const error = new Error("caller rejected readiness");
  await expect(startServer({ config: settings, handleSignals: false, onReady: () => { throw error; } })).rejects.toBe(error);
  expect(existsSync(join(settings.dataDir, "pibot.lock"))).toBe(false);
  expect(process.listenerCount("unhandledRejection")).toBe(beforeRejections.length);

  const server = await startServer({ config: settings, onReady: () => undefined });
  const added = process.listeners("unhandledRejection").filter((listener) => !beforeRejections.includes(listener));
  expect(added).toHaveLength(1);
  // Logged, not rethrown: a stray rejection leaves the process up.
  added[0]?.(new Error("stray"), Promise.resolve());
  await Promise.all([server.close(), server.close()]);
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(signals);
  expect(process.listenerCount("unhandledRejection")).toBe(beforeRejections.length);
});

it("lists the custom endpoint model once it has an address and a model id", async () => {
  const settings = config();
  const originalStorage = storageModule.createStorage;
  let storage: ReturnType<typeof createStorage> | undefined;
  vi.spyOn(storageModule, "createStorage").mockImplementation((deps) => {
    storage = originalStorage(deps);
    return storage;
  });
  const server = await startServer({ config: { ...settings, token: "test-token" }, handleSignals: false, onReady: () => undefined });
  try {
    storage?.store.settings.set("provider:custom", { baseUrl: "http://127.0.0.1:9/v1", model: "local-model" });
    const response = await fetch(`${server.url}/api/v1/models?all=1`, { headers: { authorization: "Bearer test-token" } });
    const body = (await response.json()) as { models?: { id: string }[] };
    expect(body.models?.map((model) => model.id)).toContain("custom/local-model");
  } finally {
    await server.close();
  }
});

it.each([false, true])("releases the database and lock when an MCP disposer fails (startup failure: %s)", async (failStartup) => {
  const settings = config();
  const originalStorage = storageModule.createStorage;
  const originalAssembly = assemblyModule.createAssembly;
  let storage: ReturnType<typeof createStorage> | undefined;
  vi.spyOn(storageModule, "createStorage").mockImplementation((deps) => {
    storage = originalStorage(deps);
    return storage;
  });
  vi.spyOn(assemblyModule, "createAssembly").mockImplementation((deps) => {
    const runtime = originalAssembly(deps);
    vi.spyOn(runtime.mcp, "stopAll").mockRejectedValue(new Error("MCP cleanup failed"));
    return runtime;
  });
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const error = new Error("readiness failed");
  const start = startServer({ config: settings, handleSignals: false, onReady: () => { if (failStartup) throw error; } });
  if (failStartup) {
    await expect(start).rejects.toBe(error);
    expect(logged).toHaveBeenCalledOnce();
  } else {
    const server = await start;
    await expect(server.close()).rejects.toThrow("server cleanup failed");
    await expect(server.close()).rejects.toThrow("server cleanup failed");
  }
  expect(storage).toBeDefined();
  expect(storage?.db.isOpen).toBe(false);
  expect(existsSync(join(settings.dataDir, "pibot.lock"))).toBe(false);
});
