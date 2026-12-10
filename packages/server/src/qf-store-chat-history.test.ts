import { describe, expect, it } from "vitest";
import type { ChatMessage, ResponseResult } from "@pibot/protocol";
import { createChatHistory, CORRUPTED_HISTORY_NOTICE } from "./chat-history.js";
import type { ChatDependencies, HandlerResult } from "./chat.js";
import type { BotConfig } from "./config.js";
import type { HistoryPage, InboxMessageLike, InboxRepoLike, SessionPoolLike } from "./contracts.js";

/**
 * qf-store: `chat.history` for a transcript the server cannot read.
 *
 * The task asks for "empty history plus one Chinese system notice", not an error:
 * one damaged session file must not make that bot's chat impossible to open.
 */

const BOT = "main";
const CONFIG: BotConfig = { id: BOT, name: "管家" };
const EMPTY: HistoryPage = { messages: [], tools: [], hasMore: false };

interface Harness {
  handleChatHistory: (request: Record<string, unknown>) => HandlerResult;
  errors: string[];
  warnings: string[];
  withHistory: (readHistory: ChatDependencies["readHistory"], inbox?: InboxRepoLike) => void;
}

function harness(): Harness {
  const errors: string[] = [];
  const warnings: string[] = [];
  let readHistory: ChatDependencies["readHistory"] = () => EMPTY;
  let inbox: InboxRepoLike | undefined;
  const pool: SessionPoolLike = {
    get: () => undefined,
    getOrCreate: async () => {
      throw new Error("no session in this test");
    },
    subscribe: () => () => undefined,
    dispose: async () => undefined,
    disposeAll: async () => undefined,
  };
  const deps = {
    pool,
    dataDir: "/tmp/pibot-qf-store-chat-history",
    readHistory: (query: Parameters<ChatDependencies["readHistory"]>[0]) => readHistory(query),
    get inbox() {
      return inbox;
    },
    botConfig: (botId: string) => (botId === BOT ? CONFIG : undefined),
    listBotConfigs: () => [CONFIG],
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: (_fields: Record<string, unknown>, message: string) => warnings.push(message),
      error: (_fields: Record<string, unknown>, message: string) => errors.push(message),
    },
    now: () => 1_700_000_000_000,
    broadcast: () => undefined,
    broadcastError: () => undefined,
  } as unknown as ChatDependencies;
  const { handleChatHistory } = createChatHistory(deps, () => undefined);
  return {
    handleChatHistory,
    errors,
    warnings,
    withHistory: (next, nextInbox) => {
      readHistory = next;
      inbox = nextInbox;
    },
  };
}

function historyPayload(result: HandlerResult): Extract<ResponseResult, { type: "chat.history" }> {
  if (result.ok !== true) throw new Error(`chat.history failed: ${result.code} ${result.message}`);
  if (result.result.type !== "chat.history") throw new Error(`unexpected result ${result.result.type}`);
  return result.result;
}

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return { id: "m1", botId: BOT, role: "user", text: "你好", createdAt: 1, ...overrides };
}

const inboxRow: InboxMessageLike = {
  id: "queued-1",
  botId: BOT,
  kind: "user",
  text: "还在排队",
  attachments: null,
  clientId: "c-1",
  origin: null,
  status: "queued",
  createdAt: 2,
  updatedAt: 2,
};

describe("chat.history on a damaged transcript", () => {
  it("returns the Chinese notice as a system message instead of failing", () => {
    const test = harness();
    test.withHistory(() => ({ messages: [], tools: [], hasMore: false, corrupted: true }));

    const payload = historyPayload(test.handleChatHistory({ botId: BOT }));

    expect(payload.messages).toEqual([
      { id: `corrupted-${BOT}`, botId: BOT, role: "system", text: CORRUPTED_HISTORY_NOTICE, createdAt: 1_700_000_000_000 },
    ]);
    expect(payload.hasMore).toBe(false);
    expect(payload.tools).toEqual([]);
    expect(test.warnings).toContain("chat.history skipped a damaged transcript");
  });

  it("turns a throwing reader into the same notice and logs the reason", () => {
    const test = harness();
    test.withHistory(() => {
      throw new Error("EACCES: permission denied, open 'main.jsonl'");
    });

    const payload = historyPayload(test.handleChatHistory({ botId: BOT }));

    expect(payload.messages.map((item) => item.text)).toEqual([CORRUPTED_HISTORY_NOTICE]);
    expect(test.errors).toContain("chat.history unreadable");
  });

  it("still shows what is queued in the inbox next to the notice", () => {
    const test = harness();
    const inbox = { listQueued: () => [inboxRow] } as unknown as InboxRepoLike;
    test.withHistory(() => ({ messages: [], tools: [], hasMore: false, corrupted: true }), inbox);

    const payload = historyPayload(test.handleChatHistory({ botId: BOT }));

    expect(payload.pending?.map((item) => item.clientId)).toEqual(["c-1"]);
  });

  it("leaves a readable transcript untouched", () => {
    const test = harness();
    const stored = message({ id: "read-1", text: "正常消息" });
    test.withHistory(() => ({ messages: [stored], tools: [], hasMore: false }));

    const payload = historyPayload(test.handleChatHistory({ botId: BOT }));

    expect(payload.messages).toEqual([stored]);
    expect(payload.pending).toBeUndefined();
  });
});
