import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readHistory, readLatestPlan } from "../history.js";
import { sessionFilePath, sessionsDir } from "../paths.js";

/**
 * qf-store: reading a damaged transcript must not close the chat.
 *
 * The report (qa-store-recovery, problem 2 and 3) found two ways a bad session
 * file escaped the read path: bad lines were skipped without a trace, and a
 * read-only file with a torn tail failed the whole read because pi's loader
 * "repairs" it by appending a newline.
 */

const BOT = "main";
/** chmod-based tests mean nothing when the test user can write anything. */
const permissionChecksWork = process.getuid?.() !== 0;

let dataDir = "";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "pibot-qf-store-history-"));
  mkdirSync(sessionsDir(dataDir), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

function user(text: string, timestamp: number): UserMessage {
  return { role: "user", content: text, timestamp };
}

function assistant(text: string, timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "fake",
    model: "fake-echo",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp,
  };
}

function writeSession(botId: string, messages: Parameters<SessionManager["appendMessage"]>[0][]): string {
  const file = sessionFilePath(dataDir, botId);
  const manager = SessionManager.open(file, sessionsDir(dataDir), dataDir);
  for (const message of messages) manager.appendMessage(message);
  return file;
}

function texts(botId: string): string[] {
  return readHistory({ botId, dataDir }).messages.map((message) => message.text);
}

describe("history: a damaged transcript", () => {
  it("logs a skipped bad line and still returns the messages around it", () => {
    const file = writeSession(BOT, [user("一", 1_000), assistant("二", 2_000), user("三", 3_000)]);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.splice(2, 0, '{"type":"message","id":"broken","parentId":');
    writeFileSync(file, lines.join("\n"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(texts(BOT)).toEqual(["一", "二", "三"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("skipped 1 unreadable line(s)");
  });

  it.skipIf(!permissionChecksWork)("reads a read-only transcript with a torn tail without writing", () => {
    const file = writeSession(BOT, [user("一", 1_000), assistant("二", 2_000)]);
    writeFileSync(file, `${readFileSync(file, "utf8")}{"type":"message","id":"half"`);
    const torn = readFileSync(file, "utf8");
    chmodSync(file, 0o444);
    try {
      expect(texts(BOT)).toEqual(["一", "二"]);
      // Reading must not repair the file: that is what failed with EACCES before.
      expect(readFileSync(file, "utf8")).toBe(torn);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it("reports a file that is not a session as corrupted instead of throwing", () => {
    writeFileSync(sessionFilePath(dataDir, BOT), '{"not":"a session"}\n{"type":"message","id":"x"}\n');

    expect(readHistory({ botId: BOT, dataDir })).toEqual({
      messages: [],
      tools: [],
      hasMore: false,
      corrupted: true,
    });
    // Plan rehydration runs at startup for every bot; it must not throw either.
    expect(readLatestPlan({ botId: BOT, dataDir })).toBeUndefined();
  });

  it("keeps an empty transcript an empty chat, not a corrupted one", () => {
    writeFileSync(sessionFilePath(dataDir, BOT), "");

    expect(readHistory({ botId: BOT, dataDir })).toEqual({ messages: [], tools: [], hasMore: false });
  });

  it("sees a message appended after the first read", () => {
    writeSession(BOT, [user("一", 1_000)]);
    expect(texts(BOT)).toEqual(["一"]);

    const manager = SessionManager.open(sessionFilePath(dataDir, BOT), sessionsDir(dataDir), dataDir);
    manager.appendMessage(assistant("二", 2_000));

    expect(texts(BOT)).toEqual(["一", "二"]);
  });
});
