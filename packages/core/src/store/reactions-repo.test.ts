import type { DatabaseSync } from "node:sqlite";
import type { ChatMessage } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { migrate, migrations } from "./migrations.js";
import { botReactionUserId, ReactionsRepo } from "./reactions-repo.js";
import { closeQuietly } from "./test-helpers.js";

const openDbs: DatabaseSync[] = [];

function freshRepo(): ReactionsRepo {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return new ReactionsRepo(db);
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
});

describe("ReactionsRepo", () => {
  it("scopes identical message ids and emoji to each conversation", () => {
    const repo = freshRepo();
    const targets = [{ botId: "one" }, { botId: "two" }, { roomId: "one" }, { roomId: "two" }];
    for (const scope of targets) {
      const target = { ...scope, messageId: "00abcdef" };
      expect(repo.toggle(target, "👍")).toEqual([{ emoji: "👍", count: 1, mine: true }]);
      expect(repo.add(target, "👍", botReactionUserId("one"))).toEqual([{ emoji: "👍", count: 2, mine: true }]);
      expect(repo.add(target, "👍", botReactionUserId("one"))).toHaveLength(1);
    }
    repo.toggle({ botId: "one", messageId: "00abcdef" }, "👍");
    expect(repo.list({ botId: "two" }, ["00abcdef"]).get("00abcdef")).toEqual([
      { emoji: "👍", count: 2, mine: true },
    ]);
  });

  it("preserves existing reactions when upgrading conversation uniqueness", () => {
    const db = openDb(":memory:");
    openDbs.push(db);
    migrate(db, migrations.filter((migration) => migration.version <= 26));
    const repo = new ReactionsRepo(db);
    repo.toggle({ botId: "one", messageId: "00abcdef" }, "👍", 10);
    migrate(db);
    expect(repo.list({ botId: "one" }, ["00abcdef"]).get("00abcdef")).toEqual([
      { emoji: "👍", count: 1, mine: true },
    ]);
    expect(repo.toggle({ botId: "two", messageId: "00abcdef" }, "👍", 11)).toHaveLength(1);
    expect(db.prepare("SELECT created_at FROM message_reactions WHERE bot_id = 'one'").get()).toEqual({ created_at: 10 });
  });

  it("adds, duplicates, and removes the owner's reaction", () => {
    const repo = freshRepo();
    const target = { botId: "main", messageId: "entry-1" };

    expect(repo.toggle(target, "👍", 10)).toEqual([{ emoji: "👍", count: 1, mine: true }]);
    // The same emoji again is the toggle-off, not a second row.
    expect(repo.toggle(target, "👍", 11)).toEqual([]);
    expect(repo.toggle(target, "👍", 12)).toEqual([{ emoji: "👍", count: 1, mine: true }]);
  });

  it("stores a bot reaction next to the owner's without letting the owner toggle remove it", () => {
    const repo = freshRepo();
    const target = { botId: "main", messageId: "entry-1" };

    expect(repo.add(target, "👍", botReactionUserId("main"), 10)).toEqual([{ emoji: "👍", count: 1, mine: false }]);
    // The same emoji from the bot again is a no-op, not a toggle.
    expect(repo.add(target, "👍", botReactionUserId("main"), 11)).toEqual([{ emoji: "👍", count: 1, mine: false }]);
    expect(repo.toggle(target, "👍", 12)).toEqual([{ emoji: "👍", count: 2, mine: true }]);
    expect(repo.toggle(target, "👍", 13)).toEqual([{ emoji: "👍", count: 1, mine: false }]);
    expect(repo.add(target, "❤️", botReactionUserId("main"), 14)).toEqual([
      { emoji: "👍", count: 1, mine: false },
      { emoji: "❤️", count: 1, mine: false },
    ]);
  });

  it("keeps several emoji in picker order", () => {
    const repo = freshRepo();
    const target = { roomId: "team", messageId: "room-msg-1" };

    repo.toggle(target, "🙏", 1);
    repo.toggle(target, "👍", 2);
    repo.toggle(target, "❤️", 3);

    expect(repo.list(target, ["room-msg-1"]).get("room-msg-1")).toEqual([
      { emoji: "👍", count: 1, mine: true },
      { emoji: "❤️", count: 1, mine: true },
      { emoji: "🙏", count: 1, mine: true },
    ]);
  });

  it("keeps direct-chat and room reactions apart", () => {
    const repo = freshRepo();
    repo.toggle({ botId: "main", messageId: "same-id" }, "👍", 1);

    expect(repo.list({ roomId: "team" }, ["same-id"]).size).toBe(0);
    expect(repo.toggle({ roomId: "team", messageId: "same-id" }, "❤️", 2)).toEqual([
      { emoji: "❤️", count: 1, mine: true },
    ]);
  });

  it("attaches reactions to a history page without touching untouched messages", () => {
    const repo = freshRepo();
    repo.toggle({ botId: "main", messageId: "entry-1" }, "😂", 1);
    const messages: ChatMessage[] = [
      { id: "entry-1", botId: "main", role: "assistant", text: "在", createdAt: 1 },
      { id: "entry-2", botId: "main", role: "user", text: "嗯", createdAt: 2 },
    ];

    const attached = repo.attach(messages, { botId: "main" });
    expect(attached[0]?.reactions).toEqual([{ emoji: "😂", count: 1, mine: true }]);
    expect(attached[1]).toBe(messages[1]);

    expect(repo.attach(messages, { roomId: "team" })).toEqual(messages);
  });
});
