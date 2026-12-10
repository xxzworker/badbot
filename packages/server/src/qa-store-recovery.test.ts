import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHistory, sessionFilePath, sessionsDir } from "@pibot/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChatRecovery } from "./chat-recovery.js";
import { INBOX_INTERRUPTED_NOTICE, type ChatDependencies, type PendingInbound } from "./chat.js";
import type { ChatMediaHandlers } from "./chat-media.js";
import type { BotRuntimeLike, BotSessionLike, InboxMessageLike, InboxRepoLike, PromptImage } from "./contracts.js";

/**
 * qa-store-recovery: inbox replay after a restart when the transcript on disk is
 * damaged. `inbox-recovery.test.ts` covers the happy path with a fake history
 * reader; these tests drive `createChatRecovery` against the real JSONL reader.
 */

const BROKEN_BOT = "other";

let dataDir = "";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "pibot-qa-recovery-"));
  mkdirSync(sessionsDir(dataDir), { recursive: true });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

interface LogEntry {
  level: "warn" | "error" | "info";
  message: string;
}

class FakeInbox {
  readonly rows: InboxMessageLike[] = [];

  add(input: { id: string; botId: string; text: string; status: InboxMessageLike["status"]; createdAt?: number; updatedAt?: number }): InboxMessageLike {
    const createdAt = input.createdAt ?? 1_000;
    const row: InboxMessageLike = {
      id: input.id,
      botId: input.botId,
      kind: "user",
      text: input.text,
      attachments: null,
      clientId: null,
      origin: null,
      status: input.status,
      createdAt,
      updatedAt: input.updatedAt ?? createdAt,
    };
    this.rows.push(row);
    return row;
  }

  status(id: string): InboxMessageLike["status"] | undefined {
    return this.rows.find((row) => row.id === id)?.status;
  }

  interruptRunning(): string[] {
    const bots: string[] = [];
    for (const row of this.rows) {
      if (row.status !== "running") continue;
      if (!bots.includes(row.botId)) bots.push(row.botId);
      row.status = "interrupted";
    }
    return bots;
  }

  botsWithStatus(status: InboxMessageLike["status"]): string[] {
    const bots: string[] = [];
    for (const row of this.rows) {
      if (row.status === status && !bots.includes(row.botId)) bots.push(row.botId);
    }
    return bots;
  }

  listByBot(botId: string): InboxMessageLike[] {
    return this.rows.filter((row) => row.botId === botId);
  }

  listByStatus(botId: string, status: InboxMessageLike["status"]): InboxMessageLike[] {
    return this.rows.filter((row) => row.botId === botId && row.status === status);
  }

  listQueued(botId: string): InboxMessageLike[] {
    return this.listByStatus(botId, "queued");
  }

  setStatus(id: string, status: InboxMessageLike["status"]): boolean {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row === undefined) return false;
    row.status = status;
    return true;
  }
}

interface Replayed {
  botId: string;
  text: string;
  kind: "prompt" | "followUp";
}

function fakeSession(botId: string, replayed: Replayed[]): BotSessionLike {
  return {
    botId,
    isRunning: false,
    prompt: async (text: string) => {
      replayed.push({ botId, text, kind: "prompt" });
    },
    followUp: async (text: string) => {
      replayed.push({ botId, text, kind: "followUp" });
    },
  } as unknown as BotSessionLike;
}

interface Harness {
  recovery: () => Promise<void>;
  replayed: Replayed[];
  log: LogEntry[];
  inbox: FakeInbox;
  notices: string[];
}

function harness(options: {
  inbox: FakeInbox;
  unavailableBots?: string[];
  readHistory?: ChatDependencies["readHistory"];
  noticeThrows?: boolean;
}): Harness {
  const replayed: Replayed[] = [];
  const log: LogEntry[] = [];
  const notices: string[] = [];
  const unavailable = new Set(options.unavailableBots ?? []);
  const sessions = new Map<string, BotSessionLike>();

  const pool = {
    get: (botId: string) => {
      const session = sessions.get(botId);
      return session === undefined ? undefined : runtime(botId, session);
    },
    getOrCreate: async (botId: string) => {
      if (unavailable.has(botId)) throw new Error("session unavailable");
      let session = sessions.get(botId);
      if (session === undefined) {
        session = fakeSession(botId, replayed);
        sessions.set(botId, session);
      }
      return runtime(botId, session);
    },
    subscribe: () => () => undefined,
    dispose: async () => undefined,
    disposeAll: async () => undefined,
  };

  const record = (level: LogEntry["level"]) => (fields: Record<string, unknown>, message: string) => {
    void fields;
    log.push({ level, message });
  };
  const deps = {
    pool,
    dataDir,
    readHistory: options.readHistory ?? readHistory,
    inbox: options.inbox as unknown as InboxRepoLike,
    log: { debug: () => undefined, info: record("info"), warn: record("warn"), error: record("error") },
    appendSessionNotice: (input: { botId: string; text: string }) => {
      if (options.noticeThrows === true) throw new Error("session file is read-only");
      notices.push(`${input.botId}:${input.text}`);
    },
  } as unknown as ChatDependencies;

  const media = {
    imagesFor: (_botId: string, _attachments: unknown): PromptImage[] | undefined => undefined,
  } as unknown as ChatMediaHandlers;

  const recovery = createChatRecovery(
    deps,
    media,
    (_botId: string, input: PendingInbound) => input,
    () => undefined,
  );
  return { recovery, replayed, log, inbox: options.inbox, notices };
}

function runtime(botId: string, session: BotSessionLike): BotRuntimeLike {
  return {
    botId,
    session,
    busyState: () => ({ running: false, activeJobs: 0, compacting: false }),
  };
}

/** A transcript pi can read, so the dedupe check has something to find. */
function writeReadableTranscript(botId: string, text: string, timestamp: number): void {
  const iso = new Date(timestamp).toISOString();
  const lines = [
    { type: "session", version: 3, id: `s-${botId}`, timestamp: iso, cwd: dataDir },
    { type: "message", id: `u-${botId}`, parentId: null, timestamp: iso, message: { role: "user", content: text, timestamp, pibotIdentity: { liveId: "live-u1", clientIds: ["readable"] } } },
  ];
  writeFileSync(sessionFilePath(dataDir, botId), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
}

describe("inbox recovery against a damaged transcript", () => {
  it("keeps the unreadable bot's message queued and dedupes the readable one", async () => {
    // A crash after pi wrote the row's user message but before the row was settled:
    // the readable transcript lets recovery skip the replay. qf-store: an unreadable
    // one must not replay either, because that could duplicate a persisted message.
    writeReadableTranscript("main", "已经写入", 2_000);
    writeFileSync(sessionFilePath(dataDir, BROKEN_BOT), '{"not":"a session"}\n');

    const inbox = new FakeInbox();
    inbox.add({ id: "readable", botId: "main", text: "已经写入", status: "sending", updatedAt: 1_000 });
    inbox.add({ id: "unreadable", botId: BROKEN_BOT, text: "写没写进去不知道", status: "sending", updatedAt: 1_000 });

    const test = harness({ inbox });
    await test.recovery();

    // The readable bot: deduped, nothing replayed.
    expect(inbox.status("readable")).toBe("done");
    // The unreadable bot: the row stays "sending" for the next start, nothing replayed.
    expect(inbox.status("unreadable")).toBe("sending");
    expect(test.replayed).toEqual([]);
  });

  it("skips a bot whose session cannot be created and still replays the next one", async () => {
    const inbox = new FakeInbox();
    inbox.add({ id: "a", botId: "broken", text: "打不开的会话", status: "queued" });
    inbox.add({ id: "b", botId: "main", text: "还能收到", status: "queued" });

    const test = harness({ inbox, unavailableBots: ["broken"] });
    await test.recovery();

    expect(test.log).toContainEqual({ level: "error", message: "inbox recovery: session unavailable" });
    expect(test.replayed).toEqual([{ botId: "main", text: "还能收到", kind: "prompt" }]);
    expect(inbox.status("b")).toBe("sending");
  });

  it("logs a failed restart notice and still replays what was queued", async () => {
    // A read-only transcript cannot take the notice; that must not cost the queue.
    const inbox = new FakeInbox();
    inbox.add({ id: "killed", botId: "main", text: "上一轮", status: "running" });
    inbox.add({ id: "queued", botId: "main", text: "还在排队", status: "queued" });

    const test = harness({ inbox, noticeThrows: true });
    await test.recovery();

    expect(test.log).toContainEqual({ level: "error", message: "restart notice failed" });
    expect(test.notices).toEqual([]);
    expect(test.replayed).toEqual([{ botId: "main", text: "还在排队", kind: "prompt" }]);
    expect(inbox.status("killed")).toBe("interrupted");
  });

  it("delivers the interrupted-turn notice when the transcript is readable", async () => {
    const inbox = new FakeInbox();
    inbox.add({ id: "killed", botId: "main", text: "上一轮", status: "running" });
    const test = harness({ inbox });
    await test.recovery();
    expect(test.notices).toEqual([`main:${INBOX_INTERRUPTED_NOTICE}`]);
    expect(test.replayed).toEqual([]);
  });
});
