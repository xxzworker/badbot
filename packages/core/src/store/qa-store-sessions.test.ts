import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runInNewContext } from "node:vm";
import { setFlagsFromString } from "node:v8";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHistory } from "../history.js";
import { sessionFilePath, sessionsDir } from "../paths.js";

/**
 * qa-store-recovery: the JSONL transcript after a crash or disk damage.
 *
 * pi's SessionManager owns the file format; these tests pin how pibot's
 * `readHistory` behaves when the file is torn, has a bad line, is empty, was
 * written by an older pi (v1), or cannot be written at all.
 */

const BOT = "main";
/** chmod-based tests mean nothing when the test user can write anything. */
const permissionChecksWork = process.getuid?.() !== 0;

let dataDir = "";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "pibot-qa-sessions-"));
  mkdirSync(sessionsDir(dataDir), { recursive: true });
});

afterEach(() => {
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
    provider: "deepseek",
    model: "deepseek-flash",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

/** Write a transcript the way pi does, then close it like a restarted server. */
function writeSession(botId: string, messages: Parameters<SessionManager["appendMessage"]>[0][]): string {
  const file = sessionFilePath(dataDir, botId);
  const manager = SessionManager.open(file, sessionsDir(dataDir), dataDir);
  for (const message of messages) manager.appendMessage(message);
  return file;
}

/**
 * Expose gc so the retained-memory number means "snapshot kept by the history
 * cache", not "whatever the previous test left behind".
 */
function collectGarbage(): void {
  try {
    setFlagsFromString("--expose-gc");
    (runInNewContext("gc") as () => void)();
  } catch {
    // gc is best effort; the logged number stays indicative without it.
  }
}

function texts(botId: string): string[] {
  return readHistory({ botId, dataDir }).messages.map((message) => message.text);
}

describe("history: a damaged transcript", () => {
  it("skips a malformed line and still shows the messages around it", () => {
    // A crash or a half-written disk block can leave one bad line in the middle.
    const file = writeSession(BOT, [user("一", 1_000), assistant("二", 2_000), user("三", 3_000)]);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.splice(2, 0, '{"type":"message","id":"broken","parentId":');
    writeFileSync(file, lines.join("\n"));

    expect(texts(BOT)).toEqual(["一", "二", "三"]);
  });

  it("drops a torn final line, repairs the file, and keeps the next message separate", () => {
    // This is the exact shape a SIGKILL in the middle of pi's append leaves:
    // complete lines, then a partial JSON object with no trailing newline.
    const file = writeSession(BOT, [user("一", 1_000), assistant("二", 2_000)]);
    writeFileSync(file, `${readFileSync(file, "utf8")}{"type":"message","id":"half","parentId":"x","timest`);

    expect(texts(BOT)).toEqual(["一", "二"]);

    // pi's loader repairs the missing newline; the next append must not be glued
    // onto the torn fragment, which would lose the new message too.
    const restarted = SessionManager.open(file, sessionsDir(dataDir), dataDir);
    restarted.appendMessage(user("三", 3_000));

    expect(texts(BOT)).toEqual(["一", "二", "三"]);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines[lines.length - 1]).toContain('"三"');
    expect(lines.filter((line) => line.includes('"half"'))).toHaveLength(1);
  });

  it("reads an empty transcript as an empty chat", () => {
    writeFileSync(sessionFilePath(dataDir, BOT), "");
    expect(readHistory({ botId: BOT, dataDir })).toEqual({ messages: [], tools: [], hasMore: false });
  });

  it("reports a non-empty file that is not a pi session as corrupted instead of throwing", () => {
    // qf-store changed this contract: chat.history must still open the chat. The
    // chat now says the record is damaged, and the caller decides the wording.
    for (const content of ['{"broken":true}\n{"type":"message"}\n', '{"type":"session","version":3,"id":"abc']) {
      writeFileSync(sessionFilePath(dataDir, BOT), content);
      expect(readHistory({ botId: BOT, dataDir })).toEqual({
        messages: [],
        tools: [],
        hasMore: false,
        corrupted: true,
      });
    }
  });

  it.skipIf(!permissionChecksWork)("reads a read-only transcript whose tail is torn", () => {
    // qf-store: reading never writes, so a read-only file with a half-written last
    // line still returns every complete message. pi's loader would append "\n"
    // here and fail the whole read with EACCES.
    const file = writeSession(BOT, [user("一", 1_000), assistant("二", 2_000)]);
    writeFileSync(file, `${readFileSync(file, "utf8")}{"type":"message","id":"half"`);
    const torn = readFileSync(file, "utf8");
    chmodSync(file, 0o444);
    try {
      expect(readHistory({ botId: BOT, dataDir }).messages.map((message) => message.text)).toEqual(["一", "二"]);
      // Nothing was written: the torn fragment is still the last thing in the file.
      expect(readFileSync(file, "utf8")).toBe(torn);
    } finally {
      chmodSync(file, 0o644);
    }
    // A read-only file that ends on a newline needs no repair and reads fine.
    chmodSync(file, 0o444);
    try {
      const repaired = writeSession("other", [user("完整", 1_000)]);
      chmodSync(repaired, 0o444);
      expect(readHistory({ botId: "other", dataDir }).messages.map((message) => message.text)).toEqual(["完整"]);
    } finally {
      chmodSync(file, 0o644);
      chmodSync(sessionFilePath(dataDir, "other"), 0o644);
    }
  });
});

describe("history: transcripts from an older pi", () => {
  it("reads a version-1 transcript and its index-based compaction pointer", () => {
    // Version 1 has no id/parentId and points at the compaction cut with an index;
    // pi migrates both in memory, and readHistory must still render the divider.
    const file = sessionFilePath(dataDir, BOT);
    const legacy = [
      { type: "session", version: 1, id: "legacy-session", timestamp: "2024-01-01T00:00:00.000Z", cwd: dataDir },
      { type: "message", timestamp: "2024-01-01T00:00:01.000Z", message: user("老消息", 1_000) },
      { type: "message", timestamp: "2024-01-01T00:00:02.000Z", message: assistant("旧回复", 2_000) },
      {
        type: "compaction",
        summary: "旧摘要",
        firstKeptEntryIndex: 2,
        tokensBefore: 1_234,
        timestamp: "2024-01-01T00:00:03.000Z",
      },
      { type: "message", timestamp: "2024-01-01T00:00:04.000Z", message: user("压缩后的新消息", 4_000) },
    ];
    writeFileSync(file, legacy.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "老消息"],
      ["assistant", "旧回复"],
      ["system", "上下文已压缩：压缩前约 1.2k tokens"],
      ["user", "压缩后的新消息"],
    ]);
    expect(new Set(page.messages.map((message) => message.id)).size).toBe(page.messages.length);
  });
});

describe("history: a very long conversation", () => {
  /** Direct JSONL writing: 50k `appendMessage` calls would dominate the measurement. */
  function writeLongSession(count: number, botId = BOT): string {
    const lines: string[] = [
      JSON.stringify({ type: "session", version: 3, id: `s-${botId}`, timestamp: "2025-01-01T00:00:00.000Z", cwd: dataDir }),
    ];
    let parentId: string | null = null;
    for (let index = 0; index < count; index += 1) {
      const id = `${botId}-m${String(index)}`;
      const timestamp = 1_000_000 + index * 1_000;
      const message =
        index % 2 === 0
          ? user(`第 ${String(index)} 条消息：请帮我检查一下这个文件的内容是否正确。`, timestamp)
          : assistant(`这是第 ${String(index)} 条回复：我已经检查过了，文件内容没有问题，可以继续下一步操作。`, timestamp);
      lines.push(
        JSON.stringify({
          type: "message",
          id,
          parentId,
          timestamp: new Date(timestamp).toISOString(),
          message,
        }),
      );
      parentId = id;
    }
    const file = sessionFilePath(dataDir, botId);
    writeFileSync(file, lines.join("\n") + "\n");
    return file;
  }

  it("loads 50k messages, pages through them, and stays fast on a cached read", () => {
    const file = writeLongSession(50_000);
    const bytes = readFileSync(file).byteLength;

    collectGarbage();
    const heapBefore = process.memoryUsage().heapUsed;
    const coldStart = performance.now();
    const newest = readHistory({ botId: BOT, dataDir, limit: 50 });
    const coldMs = performance.now() - coldStart;
    collectGarbage();
    const retainedMb = (process.memoryUsage().heapUsed - heapBefore) / 1_048_576;

    const warmStart = performance.now();
    const warm = readHistory({ botId: BOT, dataDir, limit: 50 });
    const warmMs = performance.now() - warmStart;

    const olderStart = performance.now();
    const older = readHistory({ botId: BOT, dataDir, limit: 50, before: 1_000_000 + 25_000 * 1_000 });
    const olderMs = performance.now() - olderStart;

    // Numbers retained for the internal store-recovery audit.
    console.log(
      `[qa-store] 50k messages: ${(bytes / 1_048_576).toFixed(1)}MB file, ` +
        `cold ${coldMs.toFixed(0)}ms (cache retains ${retainedMb.toFixed(0)}MB), ` +
        `cached ${warmMs.toFixed(1)}ms, older page ${olderMs.toFixed(1)}ms`,
    );

    expect(newest.messages).toHaveLength(50);
    expect(newest.hasMore).toBe(true);
    expect(newest.messages[newest.messages.length - 1]?.text).toContain("第 49999 条回复");
    expect(older.messages).toHaveLength(50);
    expect(older.messages[older.messages.length - 1]?.text).toContain("第 24999 条回复");
    expect(warm.messages.map((message) => message.id)).toEqual(newest.messages.map((message) => message.id));
    // A generous ceiling: catches an accidental O(n²) or a per-message file read,
    // not machine-to-machine differences.
    expect(coldMs).toBeLessThan(15_000);
    expect(retainedMb).toBeGreaterThan(0);
  }, 120_000);

});
