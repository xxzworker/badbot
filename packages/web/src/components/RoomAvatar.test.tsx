import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { BotView } from "@pibot/protocol";
import { RoomAvatar } from "./RoomAvatar.js";

const member = (id: string, name: string, avatar?: string): BotView =>
  ({ id, name, ...(avatar === undefined ? {} : { avatar }) }) as BotView;

const mascotsIn = (html: string): string[] =>
  [...html.matchAll(/class="bot-mascot mascot-([a-z]+)\s*"/g)].map((m) => m[1] ?? "");

describe("RoomAvatar", () => {
  it("gives bots that never picked an avatar distinct mascots in the member cluster", () => {
    const html = renderToStaticMarkup(
      <RoomAvatar
        room={{ id: "room-1", name: "周末出游", avatar: null }}
        members={[member("bot-1", "管家"), member("bot-2", "研究员"), member("bot-3", "运维")]}
      />
    );
    const mascots = mascotsIn(html);
    expect(mascots).toHaveLength(3);
    expect(new Set(mascots).size).toBe(3);
  });

  it("still shows picked avatars as picked", () => {
    const html = renderToStaticMarkup(
      <RoomAvatar
        room={{ id: "room-1", name: "周末出游", avatar: null }}
        members={[member("bot-1", "管家", "mascot:hex"), member("bot-2", "研究员", "🦉")]}
      />
    );
    expect(mascotsIn(html)).toEqual(["hex"]);
    expect(html).toContain("🦉");
  });
});
