import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ServerEvent } from "@pibot/protocol";
import { REACTION_EMOJIS } from "@pibot/protocol";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession } from "../bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "../fake-provider.js";
import { enterRoomTurn } from "../rooms/turn-context.js";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { ReactionsRepo } from "../store/reactions-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { createReactTool, REACT_NO_TARGET_TEXT, REACT_TOOL_NAME, type ReactToolDeps } from "./react.js";

const openDbs: DatabaseSync[] = [];
const dataDirs: string[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) closeQuietly(db);
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

function setup(overrides: Partial<ReactToolDeps> = {}) {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  const reactions = new ReactionsRepo(db);
  const events: ServerEvent[] = [];
  const tool = createReactTool({
    botId: "main",
    chatTarget: () => undefined,
    roomTarget: () => undefined,
    reactions,
    emit: (event) => events.push(event),
    ...overrides,
  });
  const context = undefined as unknown as Parameters<typeof tool.execute>[4];
  const react = (emoji: "👍" | "❤️") => tool.execute("c1", { emoji }, undefined, undefined, context);
  return { reactions, events, react };
}

function text(result: { content: Array<{ type: string; text?: string }> }): string | undefined {
  return result.content[0]?.text;
}

describe("react tool", () => {
  it("reacts to the owner message a private run answers, under both ids an open tab may use", async () => {
    const { reactions, events, react } = setup({
      chatTarget: () => ({ messageId: "entry-7", liveId: "live-7" }),
    });

    expect(text(await react("👍"))).toBe("已回 👍");
    await react("👍");

    expect(reactions.list({ botId: "main" }, ["entry-7"]).get("entry-7")).toEqual([
      { emoji: "👍", count: 1, mine: false },
    ]);
    expect(events.slice(0, 2)).toEqual([
      { type: "message.reactions", botId: "main", messageId: "entry-7", reactions: [{ emoji: "👍", count: 1, mine: false }] },
      { type: "message.reactions", botId: "main", messageId: "live-7", reactions: [{ emoji: "👍", count: 1, mine: false }] },
    ]);
  });

  it("reacts to the room message the member's turn replies to", async () => {
    const asked: string[] = [];
    const { reactions, events, react } = setup({
      chatTarget: () => ({ messageId: "entry-7", liveId: "live-7" }),
      roomTarget: (roomId) => {
        asked.push(roomId);
        return "room-msg-3";
      },
    });
    const leave = enterRoomTurn("main", "team");
    try {
      await react("❤️");
    } finally {
      leave();
    }

    expect(asked).toEqual(["team"]);
    expect(reactions.list({ roomId: "team" }, ["room-msg-3"]).get("room-msg-3")).toEqual([
      { emoji: "❤️", count: 1, mine: false },
    ]);
    expect(events).toEqual([
      { type: "message.reactions", roomId: "team", messageId: "room-msg-3", reactions: [{ emoji: "❤️", count: 1, mine: false }] },
    ]);
  });

  it("answers with a short error when nothing triggered the turn", async () => {
    const { events, react } = setup();

    expect(text(await react("👍"))).toBe(REACT_NO_TARGET_TEXT);
    const leave = enterRoomTurn("main", "team");
    try {
      expect(text(await react("👍"))).toBe(REACT_NO_TARGET_TEXT);
    } finally {
      leave();
    }
    expect(events).toEqual([]);
  });

  it("tells the model when a reaction beats a message and when it does not", () => {
    const description = createReactTool({
      botId: "main",
      chatTarget: () => undefined,
      roomTarget: () => undefined,
      reactions: { add: () => [] },
      emit: () => undefined,
    }).description ?? "";
    // Reactions: 👍/❤️ for thanks or agreement, 😂 for something funny, one per
    // message, never a stand-in for an answer or the opening line before longer work.
    expect(description).toContain("谢了或同意用 👍 或 ❤️");
    expect(description).toContain("好笑用 😂");
    expect(description).toContain("一条消息只回一个");
    expect(description).toContain("不能拿表情代替");
    expect(description).toContain("正式、紧张或对方不高兴时别回");
    // Only emojis the protocol accepts, so the enum and the copy cannot drift apart.
    const named = description.match(/\p{Extended_Pictographic}\uFE0F?/gu) ?? [];
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((emoji) => !(REACTION_EMOJIS as readonly string[]).includes(emoji))).toEqual([]);
  });

  it("ends a short acknowledgement with one reaction and no extra text (fake provider)", async () => {
    registerFakeProvider();
    const db = openDb(":memory:");
    migrate(db);
    openDbs.push(db);
    const reactions = new ReactionsRepo(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-react-"));
    dataDirs.push(dataDir);
    setFakeProviderResponses([
      fauxAssistantMessage(fauxToolCall(REACT_TOOL_NAME, { emoji: "❤️" })),
      fauxAssistantMessage("NO_REPLY"),
    ]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [
        createReactTool({
          botId: "main",
          chatTarget: () => ({ messageId: "entry-7", liveId: "live-7" }),
          roomTarget: () => undefined,
          reactions,
          emit: () => undefined,
        }),
      ],
    });
    const texts: string[] = [];
    session.subscribe((event) => {
      if (event.type === "message.end" && event.message.role === "assistant") texts.push(event.message.text);
    });
    await session.prompt("弄成 md 就行了，谢谢啦");
    await session.dispose();

    expect(reactions.list({ botId: "main" }, ["entry-7"]).get("entry-7")).toEqual([
      { emoji: "❤️", count: 1, mine: false },
    ]);
    // The reaction is the whole reply: the NO_REPLY closing line is blanked by the runtime,
    // so nothing but the emoji reached the owner.
    expect(texts.every((text) => text.trim() === "")).toBe(true);
  });
});
