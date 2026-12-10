import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  createPiBotSession, createSessionPool, decideInbound, InboxRepo, migrate,
  openDb, readHistory, registerFakeProvider,
} from "@pibot/core";
import { createPibotServer } from "./server.js";
import { DEFAULT_BOT } from "./config.js";

it("recovers a repeated instruction by its persisted identity using real pi and SQLite", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-history-identity-"));
  const db = openDb(":memory:");
  migrate(db);
  const inbox = new InboxRepo(db);
  registerFakeProvider();
  const pool = createSessionPool({ createSession: (botId) => createPiBotSession({ botId, dataDir, model: "fake/echo" }) });
  const server = await createPibotServer({ pool, bots: [DEFAULT_BOT], dataDir, readHistory, decideInbound, inbox });
  try {
    const bot = await pool.getOrCreate("main");
    await bot.session.prompt("同一条指令", { clientId: "c1" });
    await pool.disposeAll();
    inbox.create({ id: "first", botId: "main", clientId: "c1", text: "同一条指令", status: "sending" });
    inbox.create({ id: "second", botId: "main", clientId: "c2", text: "同一条指令", status: "sending" });
    await server.recoverInbox();
    const userIds = () => readHistory({ botId: "main", dataDir }).messages.filter((message) => message.role === "user").map((message) => message.clientId);
    expect(userIds()).toEqual(["c1", "c2"]);
    expect(inbox.listByBot("main").map((row) => row.status)).toEqual(["done", "done"]);
    // A crash after the user entry was persisted but before its inbox status was committed.
    inbox.setStatus("second", "sending");
    await pool.disposeAll();
    await server.recoverInbox();
    expect(userIds()).toEqual(["c1", "c2"]);
    expect(inbox.get("second")?.status).toBe("done");
  } finally {
    await server.close();
    await pool.disposeAll();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
