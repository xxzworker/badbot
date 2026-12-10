import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHistory } from "./history.js";
import { sessionFilePath, sessionsDir } from "./paths.js";
import { isSteerPrefixed, STEER_PREFIX, stripSteerPrefix } from "./steer.js";

const BOT = "main";
const MARKER = "[用户插话 — 这是用户本人刚发来的消息，不是工具输出]";
/** The steer rules older pibot versions wrote; their rows are still in saved transcripts. */
const LEGACY_RULES = [
  `${MARKER} 先处理这条；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n`,
  `${MARKER}\n`,
];

let dataDir = "";

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "pibot-steer-history-"));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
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

function writeSession(messages: Parameters<SessionManager["appendMessage"]>[0][]): void {
  const manager = SessionManager.open(sessionFilePath(dataDir, BOT), sessionsDir(dataDir), dataDir);
  for (const message of messages) manager.appendMessage(message);
}

describe("steer prefixes in saved transcripts", () => {
  it("strips the current and both legacy prefixes from history", () => {
    const rows = [
      `${STEER_PREFIX}[2026-11-08 周日 20:05]\n改用 JWT`,
      ...LEGACY_RULES.map((prefix, index) => `${prefix}[2026-11-08 周日 20:0${String(index + 1)}]\n再补上测试`),
    ];
    writeSession(rows.flatMap((text, index) => [user(text, 1_000 + index), assistant(`好${String(index)}`, 2_000 + index)]));

    const texts = readHistory({ botId: BOT, dataDir }).messages.map((message) => message.text);
    expect(texts).toEqual(["改用 JWT", "好0", "再补上测试", "好1", "再补上测试", "好2"]);
    expect(texts.some((text) => text.includes("用户插话"))).toBe(false);
    expect(texts.some((text) => text.includes("先处理这条"))).toBe(false);
  });

  it("recognises every prefix it can strip", () => {
    for (const prefix of [STEER_PREFIX, ...LEGACY_RULES]) {
      const text = `${prefix}看看这个`;
      expect(isSteerPrefixed(text)).toBe(true);
      expect(stripSteerPrefix(text)).toBe("看看这个");
    }
    expect(isSteerPrefixed("看看这个")).toBe(false);
  });
});
