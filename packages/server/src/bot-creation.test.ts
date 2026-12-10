import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotsRepo, migrate, openDb } from "@pibot/core";
import { DEFAULT_CAPABILITIES, type ServerEvent } from "@pibot/protocol";
import { createPersistedBot } from "./bot-creation.js";
import type { DatabaseSync } from "node:sqlite";

const openDbs: DatabaseSync[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    if (db.isOpen) db.close();
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dependencies(repo: BotsRepo, events: ServerEvent[], now = 42) {
  return {
    store: { bots: repo },
    now: () => now,
    defaultModel: () => "fake/echo",
    getRuntime: () => undefined,
    broadcast: (event: ServerEvent) => events.push(event),
  };
}

describe("persistent bot creation service", () => {
  it("persists the HTTP defaults and broadcasts only after the row exists", async () => {
    const db = openDb(":memory:");
    migrate(db);
    openDbs.push(db);
    const repo = new BotsRepo(db);
    const events: ServerEvent[] = [];

    const created = await createPersistedBot(dependencies(repo, events), {
      id: "architect",
      name: " 架构研究助手 ",
      persona: "长期研究软件架构。",
    });

    expect(created).toMatchObject({
      id: "architect",
      name: "架构研究助手",
      persona: "长期研究软件架构。",
      model: "fake/echo",
      busyMode: "steer",
      quietHours: null,
      machine: null,
      capabilities: DEFAULT_CAPABILITIES,
    });
    expect(events).toEqual([{ type: "bot.update", bot: expect.objectContaining({ id: "architect", name: "架构研究助手" }) }]);
    expect(repo.get("architect")?.id).toBe("architect");
  });

  it("does not write on invalid, duplicate, or denied requests", async () => {
    const db = openDb(":memory:");
    migrate(db);
    openDbs.push(db);
    const repo = new BotsRepo(db);
    const events: ServerEvent[] = [];
    const deps = dependencies(repo, events);

    await expect(createPersistedBot(deps, { id: "Bad", name: "错误", persona: "x" })).rejects.toThrow("机器人 id");
    await expect(createPersistedBot(deps, { id: "blank", name: " ", persona: "x" })).rejects.toThrow("请填写名称");
    await expect(createPersistedBot(deps, { id: "machine", name: "机器", persona: "x", machine: "remote" })).rejects.toThrow("工作电脑无效");
    await expect(createPersistedBot(deps, { id: "empty-model", name: "模型", persona: "x", model: " " })).rejects.toThrow("模型无效");

    await createPersistedBot(deps, { id: "duplicate", name: "第一个", persona: "x" });
    await expect(createPersistedBot(deps, { id: "duplicate", name: "第二个", persona: "x" })).rejects.toThrow("已存在");
    expect(repo.list().map((bot) => bot.id)).toEqual(["duplicate"]);
    expect(events).toHaveLength(1);
  });

  it("survives closing and reopening the store", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pibot-create-bot-"));
    tempDirs.push(tempDir);
    const first = openDb(join(tempDir, "pibot.db"));
    migrate(first);
    const firstRepo = new BotsRepo(first);
    await createPersistedBot(dependencies(firstRepo, []), {
      id: "surviving",
      name: "常驻研究员",
      persona: "持续整理研究结论。",
    });
    first.close();

    const second = openDb(join(tempDir, "pibot.db"));
    openDbs.push(second);
    migrate(second);
    expect(new BotsRepo(second).get("surviving")).toMatchObject({ name: "常驻研究员", persona: "持续整理研究结论。" });
  });
});
