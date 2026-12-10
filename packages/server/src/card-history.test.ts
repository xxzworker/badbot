import { describe, expect, it } from "vitest";
import type { ToolCallView } from "@pibot/protocol";
import { CardsRepo, createAskUserGate, createRequestSecretGate, enterRoomTurn, migrate, openDb } from "@pibot/core";
import { openCards, withCardState } from "./card-history.js";

function gates() {
  const db = openDb(":memory:");
  migrate(db);
  const repo = new CardsRepo(db);
  return {
    askUserGate: createAskUserGate({ repo }),
    secretGate: createRequestSecretGate({ repo, onSaveSecret: () => undefined }),
  };
}

function row(id: string, name: string): ToolCallView {
  return { id, botId: "main", messageId: "m1", name, class: "card", summary: name, status: "ok", startedAt: 1, endedAt: 2 };
}

describe("card history", () => {
  it("lists each conversation's open cards and keeps a group's out of the private chat", () => {
    const g = gates();
    g.askUserGate.open({ botId: "main", askId: "a1", question: "q", options: ["x", "y"] });
    const leave = enterRoomTurn("main", "team");
    g.secretGate.open({ botId: "main", secretId: "s1", keyName: "K" });
    leave();
    expect(openCards(g, { botId: "main" }).map((card) => card.type)).toEqual(["ask.request"]);
    expect(openCards(g, { roomId: "team" }).map((card) => card.type)).toEqual(["secret.request"]);
    expect(openCards(g, { botId: "other" })).toEqual([]);
  });

  it("shows how each card ended on its tool row", async () => {
    const g = gates();
    for (const id of ["picked", "void"]) g.askUserGate.open({ botId: "main", askId: id, question: "q", options: ["x", "y"] });
    for (const id of ["key-open", "key-saved", "key-cancelled"]) g.secretGate.open({ botId: "main", secretId: id, keyName: "K" });
    g.askUserGate.resolve("picked", "y");
    g.askUserGate.skipPending("main", "private");
    g.askUserGate.open({ botId: "main", askId: "still-open", question: "q", options: ["x", "y"] });
    await g.secretGate.resolve("key-saved", { decision: "provided", value: "v" });
    await g.secretGate.resolve("key-cancelled", { decision: "cancelled" });

    const rows = withCardState(
      [
        row("still-open", "ask_user"),
        row("picked", "ask_user"),
        row("void", "ask_user"),
        row("key-open", "request_secret"),
        row("key-saved", "request_secret"),
        row("key-cancelled", "request_secret"),
        row("legacy", "ask_user"),
      ],
      g,
    );
    expect(rows.map((tool) => [tool.id, tool.status, tool.output])).toEqual([
      ["still-open", "running", undefined],
      ["picked", "ok", "y"],
      ["void", "cancelled", undefined],
      ["key-open", "running", undefined],
      ["key-saved", "ok", "已提供"],
      ["key-cancelled", "ok", "未提供"],
      ["legacy", "ok", undefined],
    ]);
    expect(rows[0]?.endedAt).toBeUndefined();
    // A group never sees what the owner picked.
    expect(withCardState([row("picked", "ask_user")], g, true)[0]?.output).toBeUndefined();
  });
});
