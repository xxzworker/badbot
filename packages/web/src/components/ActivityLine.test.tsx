import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActivityLine } from "./ActivityLine.js";
import { defaultMascotId } from "./BotAvatar.js";

const mascotIn = (html: string): string | undefined => /class="bot-mascot mascot-([a-z]+)/.exec(html)?.[1];

function lineFor(bot: { id: string; avatar?: string | null }): string {
  return renderToStaticMarkup(
    <ActivityLine bot={bot} text="思考中" activity={{ kind: "thinking", label: "思考中", since: 1 }} />,
  );
}

describe("ActivityLine avatar", () => {
  it("draws each bot's picked mascot", () => {
    expect(mascotIn(lineFor({ id: "a", avatar: "mascot:ink" }))).toBe("ink");
    expect(mascotIn(lineFor({ id: "b", avatar: "mascot:turbo" }))).toBe("turbo");
  });

  it("gives a bot without a picked avatar its own mascot, not the shared hexagon", () => {
    // A raw null avatar used to reach BotAvatar, which has no id to hash and drew hex for every bot.
    const ids = ["main", "bot-1", "bot-2", "bot-3"];
    const drawn = ids.map((id) => mascotIn(lineFor({ id, avatar: null })));
    expect(drawn).toEqual(ids.map((id) => defaultMascotId(id)));
    expect(new Set(drawn).size).toBeGreaterThan(1);
    expect(mascotIn(lineFor({ id: "main", avatar: "🤖" }))).toBe(defaultMascotId("main"));
  });
});
