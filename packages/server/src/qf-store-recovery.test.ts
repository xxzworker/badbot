import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHistory, sessionFilePath, sessionsDir } from "@pibot/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChatRecovery } from "./chat-recovery.js";
import type { ChatDependencies, PendingInbound } from "./chat.js";
import type { ChatMediaHandlers } from "./chat-media.js";
import type { BotRuntimeLike, BotSessionLike, InboxMessageLike, InboxRepoLike, PromptImage } from "./contracts.js";

/**
 * qf-store: inbox replay must not double a message after a restart.
 *
 * The report (qa-store-recovery, problem 3) found the duplicate path: a read-only
 * transcript with a torn tail made the dedupe check throw, the row was replayed
 * blind, and the owner saw the same message twice. Rows also come back when a
 * client retries a send; the retry carries the same clientId.
 */

const BOT = "main";
const DATA_TIMEOUT = 10_000;
/** chmod-based tests mean nothing when the test user can write anything. */
const permissionChecksWork = process.getuid?.() !== 0;

let dataDir = "";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "pibot-qf-store-recovery-"));
  mkdirSync(sessionsDir(dataDir), { recursive: true });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

class FakeInbox {
  readonly rows: InboxMessageLike[] = [];
  readonly setStatusCalls: string[] = [];

  add(input: {
    id: string;
    text: string;
    status: InboxMessageLike["status"];
    clientId?: string;
    updatedAt?: number;
  }): InboxMessageLike {
    const createdAt = input.updatedAt ?? 1_000;
    const row: InboxMessageLike = {
      id: input.id,
      botId: BOT,
      kind: "user",
      text: input.text,
      attachments: null,
      clientId: input.clientId ?? null,
      origin: null,
      status: input.status,
      createdAt,
      updatedAt: createdAt,
    };
    this.rows.push(row);
    return row;
  }

  status(id: string): InboxMessageLike["status"] | undefined {
    return this.rows.find((row) => row.id === id)?.status;
  }

  listQueued(): InboxMessageLike[] {
    return this.listByStatus(BOT, "queued");
  }

  listByBot(): InboxMessageLike[] {
    return this.rows.filter((row) => row.botId === BOT);
  }

  listByStatus(_botId: string, status: InboxMessageLike["status"]): InboxMessageLike[] {
    return this.rows.filter((row) => row.status === status);
  }

  botsWithStatus(status: InboxMessageLike["status"]): string[] {
    return this.rows.some((row) => row.status === status) ? [BOT] : [];
  }

  setStatus(id: string, status: InboxMessageLike["status"]): boolean {
    this.setStatusCalls.push(id);
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row === undefined) return false;
    row.status = status;
    return true;
  }

  interruptRunning(): string[] {
    return [];
  }

  settleRunning(): number {
    return 0;
  }

  pruneSettled(): number {
    return 0;
  }
}

interface Harness {
  recovery: () => Promise<void>;
  replayed: string[];
  log: Array<{ level: "warn" | "error" | "info"; message: string }>;
}

function harness(inbox: FakeInbox): Harness {
  const replayed: string[] = [];
  const log: Array<{ level: "warn" | "error" | "info"; message: string }> = [];
  const session: BotSessionLike = {
    botId: BOT,
    isRunning: false,
    prompt: async (text: string) => {
      replayed.push(text);
    },
    followUp: async (text: string) => {
      replayed.push(text);
    },
  } as unknown as BotSessionLike;
  const runtime: BotRuntimeLike = {
    botId: BOT,
    session,
    busyState: () => ({ running: false, activeJobs: 0, compacting: false }),
  };
  const record = (level: "warn" | "error" | "info") => (fields: Record<string, unknown>, message: string) => {
    void fields;
    log.push({ level, message });
  };
  const deps = {
    pool: {
      get: () => undefined,
      getOrCreate: async () => runtime,
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    },
    dataDir,
    readHistory,
    inbox: inbox as unknown as InboxRepoLike,
    log: { debug: () => undefined, info: record("info"), warn: record("warn"), error: record("error") },
    appendSessionNotice: () => undefined,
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
  return { recovery, replayed, log };
}

/** A transcript pi can read, so the dedupe check has something to find. */
function writeTranscript(text: string, timestamp: number, tornTail = false): string {
  const iso = new Date(timestamp).toISOString();
  const lines = [
    { type: "session", version: 3, id: "s-main", timestamp: iso, cwd: dataDir },
    { type: "message", id: "u-1", parentId: null, timestamp: iso, message: { role: "user", content: text, timestamp, pibotIdentity: { liveId: "live-u1", clientIds: ["sending"] } } },
  ];
  const file = sessionFilePath(dataDir, BOT);
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n" + (tornTail ? '{"type":"message","id":"half"' : ""));
  return file;
}

describe("inbox replay after a restart", () => {
  it("replays a retried send once and settles the duplicate by clientId", async () => {
    const inbox = new FakeInbox();
    inbox.add({ id: "first", text: "只发一次", status: "queued", clientId: "c-9" });
    inbox.add({ id: "retry", text: "只发一次", status: "queued", clientId: "c-9" });

    const test = harness(inbox);
    await test.recovery();

    expect(test.replayed).toEqual(["只发一次"]);
    expect(inbox.status("retry")).toBe("done");
    expect(test.log).toContainEqual({ level: "info", message: "deduplicated inbox replay" });
  });

  it("skips a row whose clientId already settled", async () => {
    const inbox = new FakeInbox();
    inbox.add({ id: "older", text: "已经发过", status: "done", clientId: "c-7" });
    inbox.add({ id: "retry", text: "已经发过", status: "queued", clientId: "c-7" });

    const test = harness(inbox);
    await test.recovery();

    // Only the queued copy is a candidate; its settled twin means it was delivered.
    expect(test.replayed).toEqual([]);
    expect(inbox.status("retry")).toBe("done");
  });

  it("does not replay when the transcript itself cannot be read", async () => {
    writeFileSync(sessionFilePath(dataDir, BOT), '{"not":"a session"}\n');
    const inbox = new FakeInbox();
    inbox.add({ id: "unknown", text: "不知道写进去没有", status: "sending" });

    const test = harness(inbox);
    await test.recovery();

    expect(test.replayed).toEqual([]);
    // Left pending on purpose: the next start can decide, this one cannot.
    expect(inbox.status("unknown")).toBe("sending");
  });

  it.skipIf(!permissionChecksWork)(
    "dedupes a read-only transcript with a torn tail instead of replaying it",
    async () => {
      // The exact shape from the report: pi wrote the user message, the process died
      // mid-line, and the volume is read-only, so the old code failed the whole check.
      const file = writeTranscript("写过一次", 2_000, true);
      const torn = readFileSync(file, "utf8");
      chmodSync(file, 0o444);
      try {
        const inbox = new FakeInbox();
        inbox.add({ id: "sending", text: "写过一次", status: "sending", updatedAt: 1_000 });

        const test = harness(inbox);
        await test.recovery();

        expect(test.replayed).toEqual([]);
        expect(inbox.status("sending")).toBe("done");
        // Reading still must not repair the file.
        expect(readFileSync(file, "utf8")).toBe(torn);
      } finally {
        chmodSync(file, 0o644);
      }
    },
    DATA_TIMEOUT,
  );
});
