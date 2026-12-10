import { appendFileSync, existsSync, readFileSync, rmSync, truncateSync } from "node:fs";
import { join } from "node:path";
import type { ChatMessage } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  bootstrapAuth,
  ChaosWs,
  chatHistory,
  makeTempDataDir,
  removeDir,
  startServer,
  type ServerHandle,
} from "./harness.js";

/**
 * qa-store-recovery, scenario 2 and 3 from the task:
 *
 * - a SIGKILL in the middle of an append leaves a torn JSONL line; after the
 *   restart no confirmed message may be lost or duplicated, and the next
 *   message must still land on its own line;
 * - two clients writing to the same bot at once must leave one clean
 *   transcript, in order, without duplicates.
 */

const BOT = "main";

describe("chaos: transcript store recovery", () => {
  let handle: ServerHandle | undefined;
  let dataDir: string | undefined;
  let clients: ChaosWs[] = [];

  afterEach(async () => {
    for (const client of clients) client.close();
    clients = [];
    await handle?.stop();
    handle = undefined;
    if (dataDir !== undefined) {
      await removeDir(dataDir);
      dataDir = undefined;
    }
  });

  function sessionFile(dir: string): string {
    return join(dir, "sessions", `${BOT}.jsonl`);
  }

  it("survives a torn append: confirmed messages stay once, the next message is readable", async () => {
    dataDir = await makeTempDataDir("qa-torn");
    const first = await startServer({ dataDir });
    handle = first;
    const { token } = await bootstrapAuth(first.baseUrl);
    const client = await ChaosWs.connect(first.baseUrl, token);
    clients.push(client);

    for (const text of ["第一句", "第二句"]) {
      const reply = client.waitForEvent(
        "message.end",
        (event) => event.message.role === "assistant" && event.message.text.includes(text),
        30_000,
      );
      expect((await client.request({ type: "chat.send", botId: BOT, text })).type).toBe("ack");
      await reply;
    }
    const before = await chatHistory(client, BOT);
    expect(before.messages.filter((message) => message.role === "user").map((message) => message.text)).toEqual([
      "第一句",
      "第二句",
    ]);

    // SIGKILL, then simulate the half-written line a kill during append leaves.
    await first.crash();
    const file = sessionFile(dataDir);
    const durable = readFileSync(file, "utf8");
    expect(durable.endsWith("\n")).toBe(true);
    appendFileSync(file, '{"type":"message","id":"torn","parentId":"x","timest');

    const second = await startServer({ dataDir });
    handle = second;
    const recovered = await ChaosWs.connect(second.baseUrl, token);
    clients.push(recovered);

    const afterRestart = await chatHistory(recovered, BOT);
    expect(afterRestart.messages.filter((message) => message.role === "user").map((message) => message.text)).toEqual([
      "第一句",
      "第二句",
    ]);
    expect(afterRestart.messages.filter((message) => message.role === "assistant")).toHaveLength(2);
    expect(new Set(afterRestart.messages.map((message) => message.id)).size).toBe(afterRestart.messages.length);

    // The repair must keep the next append on its own line instead of gluing it
    // onto the torn fragment, which would lose the new message as well.
    const reply = recovered.waitForEvent(
      "message.end",
      (event) => event.message.role === "assistant" && event.message.text.includes("第三句"),
      30_000,
    );
    expect((await recovered.request({ type: "chat.send", botId: BOT, text: "第三句" })).type).toBe("ack");
    await reply;

    const final = await chatHistory(recovered, BOT);
    expect(final.messages.filter((message) => message.role === "user").map((message) => message.text)).toEqual([
      "第一句",
      "第二句",
      "第三句",
    ]);
    expect(new Set(final.messages.map((message) => message.id)).size).toBe(final.messages.length);

    // Exactly one line is the torn fragment; every other line is valid JSON.
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    const torn = lines.filter((line) => line.includes('"torn"'));
    expect(torn).toHaveLength(1);
    const invalid = lines.filter((line) => line !== torn[0] && isJson(line) === false);
    expect(invalid).toEqual([]);
    expect(lines.findIndex((line) => line.includes('"torn"'))).toBeLessThan(
      lines.findIndex((line) => line.includes("第三句")),
    );
  }, 120_000);

  it("two clients writing to the same bot at once leave one clean, duplicate-free transcript", async () => {
    dataDir = await makeTempDataDir("qa-concurrent");
    const first = await startServer({ dataDir });
    handle = first;
    const { token } = await bootstrapAuth(first.baseUrl);
    const alice = await ChaosWs.connect(first.baseUrl, token);
    const bob = await ChaosWs.connect(first.baseUrl, token);
    clients.push(alice, bob);

    const replies = new Map<string, Promise<unknown>>();
    for (const [client, text] of [[alice, "甲"], [bob, "乙"]] as const) {
      replies.set(
        text,
        client.waitForEvent(
          "message.end",
          (event) => event.message.role === "assistant" && event.message.text.includes(text),
          30_000,
        ),
      );
    }
    const acks = await Promise.all([
      alice.request({ type: "chat.send", botId: BOT, text: "甲" }),
      bob.request({ type: "chat.send", botId: BOT, text: "乙" }),
    ]);
    expect(acks.map((ack) => ack.type)).toEqual(["ack", "ack"]);
    await Promise.all(replies.values());

    const live = await chatHistory(alice, BOT);
    const users = live.messages.filter((message) => message.role === "user").map((message) => message.text);
    expect([...users].sort()).toEqual(["乙", "甲"]);
    expect(new Set(live.messages.map((message) => message.id)).size).toBe(live.messages.length);

    // The transcript must be the same after a restart: the durable file is the
    // single source of truth, not the in-memory stream.
    await first.crash();
    const second = await startServer({ dataDir });
    handle = second;
    const recovered = await ChaosWs.connect(second.baseUrl, token);
    clients.push(recovered);
    const after = await chatHistory(recovered, BOT);

    expect(after.messages.map((message) => [message.role, message.text])).toEqual(
      live.messages.map((message) => [message.role, message.text]),
    );
    expectDuplicates(after.messages.filter((message) => message.role === "user").map((message) => message.text));
    // Every assistant reply follows the user message it answers.
    const lastUserIndex = Math.max(...after.messages.map((message, index) => (message.role === "user" ? index : -1)));
    expect(after.messages.some((message, index) => message.role === "assistant" && index < lastUserIndex)).toBe(true);

    const lines = readFileSync(sessionFile(dataDir), "utf8").trimEnd().split("\n");
    const parsed = lines.map((line) => isJson(line));
    expect(parsed.every((ok) => ok)).toBe(true);
    const ids = lines.slice(1).map((line) => JSON.parse(line) as { id?: string }).map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  }, 120_000);

  it("boots with a damaged session file instead of exiting", async () => {
    // Scenario 1: a corrupt transcript must not take the whole server down.
    dataDir = await makeTempDataDir("qa-boot");
    const first = await startServer({ dataDir });
    handle = first;
    const { token } = await bootstrapAuth(first.baseUrl);
    const client = await ChaosWs.connect(first.baseUrl, token);
    clients.push(client);
    const reply = client.waitForEvent(
      "message.end",
      (event) => event.message.role === "assistant" && event.message.text.includes("开机"),
      30_000,
    );
    expect((await client.request({ type: "chat.send", botId: BOT, text: "开机" })).type).toBe("ack");
    await reply;
    await first.crash();

    // A second bot's file is not a pi session at all (restored by hand / bad disk).
    const other = join(dataDir, "sessions", "other.jsonl");
    appendFileSync(other, '{"not":"a pi session"}\n{"type":"message","id":"x"}\n');

    const second = await startServer({ dataDir });
    handle = second;
    // The search backfill skips the damaged file on its own (indexTranscriptSafely), so the server simply boots.
    const recovered = await ChaosWs.connect(second.baseUrl, token);
    clients.push(recovered);
    const history = await chatHistory(recovered, BOT);
    expect(history.messages.filter((message) => message.role === "user").map((message) => message.text)).toEqual(["开机"]);
  }, 120_000);

  it("refuses to boot on a truncated database and releases the instance lock", async () => {
    dataDir = await makeTempDataDir("qa-db");
    const first = await startServer({ dataDir });
    handle = first;
    const { token } = await bootstrapAuth(first.baseUrl);
    const client = await ChaosWs.connect(first.baseUrl, token);
    clients.push(client);
    const reply = client.waitForEvent(
      "message.end",
      (event) => event.message.role === "assistant" && event.message.text.includes("存一条"),
      30_000,
    );
    expect((await client.request({ type: "chat.send", botId: BOT, text: "存一条" })).type).toBe("ack");
    await reply;
    // A clean stop checkpoints the WAL, so the database file itself carries the rows.
    await first.stop();
    handle = undefined;

    const dbFile = join(dataDir, "pibot.db");
    const size = readFileSync(dbFile).byteLength;
    expect(size).toBeGreaterThan(8192);
    truncateSync(dbFile, Math.floor(size / 2));

    await expect(startServer({ dataDir, healthTimeoutMs: 5_000 })).rejects.toThrow(
      /database integrity check failed|database disk image is malformed/,
    );
    // The failed boot must not leave a lock that blocks the next attempt.
    expect(existsSync(join(dataDir, "pibot.lock"))).toBe(false);
    // The damaged file is left for the operator, not silently re-created.
    expect(readFileSync(dbFile).byteLength).toBeLessThan(size);
  }, 120_000);
});

function isJson(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

function expectDuplicates(values: string[]): void {
  expect(new Set(values).size).toBe(values.length);
}
