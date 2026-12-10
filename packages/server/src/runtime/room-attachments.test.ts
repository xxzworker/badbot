import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@pibot/core";
import type { Attachment } from "@pibot/protocol";
import { expect, it, vi } from "vitest";
import type { ServerConfig } from "../config.js";
import type { BotRuntimeLike } from "../contracts.js";
import { createAssembly, type AssemblyRuntime } from "./assembly.js";
import { createHelpers } from "./helpers.js";
import { createJobs } from "./jobs.js";
import { createStorage } from "./storage.js";

it("hands room files to upload preparation and converts only images into image blocks", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-room-attachments-"));
  vi.stubEnv("PIBOT_WORKSPACE", join(dataDir, "workspace"));
  const config: ServerConfig = {
    port: 0, host: "127.0.0.1", dataDir, busyMode: "steer", bots: [],
    trustProxy: false, trustedProxies: [], sessionIdleMinutes: 0,
    contextBudgetTokens: 0, cacheRetention: "short", localLogin: false,
  };
  let createMember: core.RoomRuntimeOptions["createMemberSession"] | undefined;
  const runtimeCore = { ...core, createRoomRuntime: (options: core.RoomRuntimeOptions) => {
    createMember = options.createMemberSession;
    return core.createRoomRuntime(options);
  } };
  const storage = createStorage({ core, config, fakeModelEnabled: false, allowPrivateFetch: false });
  let assembly: AssemblyRuntime | undefined;
  try {
    const jobs = createJobs({ core, storage, emit: () => undefined,
      getPool: () => { if (assembly === undefined) throw new Error("not ready"); return assembly.pool; },
      getRooms: () => assembly?.getRooms(),
    });
    const helpers = createHelpers({ core, storage, store: storage.store, approvalGate: jobs.approvalGate, jobRuntime: jobs.jobRuntime, config, fakeModelEnabled: false, allowPrivateFetch: false });
    assembly = createAssembly({ core: runtimeCore, storage, jobs, helpers, store: storage.store,
      emitRef: { emit: () => undefined }, unattended: { allowed: () => true, take: () => true },
      runLog: { info: () => undefined },
    });
    mkdirSync(join(dataDir, "media"), { recursive: true });
    writeFileSync(join(dataDir, "media", "photo.png"), "image bytes");
    writeFileSync(join(dataDir, "media", "notes.txt"), "readable text");
    writeFileSync(join(dataDir, "media", "report.pdf"), "%PDF-1.7");
    const prompt = vi.fn(async () => undefined);
    vi.spyOn(assembly.pool, "getOrCreate").mockResolvedValue({ session: {
      subscribe: () => () => undefined, prompt,
    } } as unknown as BotRuntimeLike);
    const attachments: Attachment[] = [
      { kind: "file", url: "/api/v1/media/notes.txt", name: "notes.txt" },
      { kind: "file", url: "/api/v1/media/report.pdf", name: "report.pdf" },
      { kind: "image", url: "/api/v1/media/photo.png", mimeType: "image/png" },
    ];
    if (createMember === undefined) throw new Error("missing room member factory");
    const member = await createMember("team", "main");
    await member.prompt("读一下", { attachments });
    expect(prompt).toHaveBeenCalledWith("读一下", { roomId: "team", attachments, images: [
      { type: "image", data: Buffer.from("image bytes").toString("base64"), mimeType: "image/png" },
    ] });
  } finally {
    assembly?.getRooms()?.stop();
    assembly?.scheduler.stop();
    await assembly?.pool.disposeAll();
    await assembly?.mcp.stopAll();
    await assembly?.browserScreen.stop();
    await storage.ssh.close();
    storage.db.close();
    storage.instanceLock.release();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
