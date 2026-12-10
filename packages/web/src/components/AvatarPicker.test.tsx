import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AVATAR_COLORS, AvatarPicker } from "./AvatarPicker.js";
import { BotAvatar, MASCOT_IDS, botAvatarOf, defaultMascotId, mascotAccent, mascotColor, mascotOf } from "./BotAvatar.js";
import { newBotAvatar } from "./CreateBotDialog.js";

describe("avatar customization", () => {
  it("renders every shape with an independent color and keeps old values", () => {
    expect(MASCOT_IDS).toHaveLength(20);
    for (const shape of MASCOT_IDS) {
      const avatar = `mascot:${shape}:#2563eb`;
      expect(mascotOf(avatar)).toBe(shape);
      expect(mascotColor(avatar)).toBe("#2563eb");
      expect(renderToStaticMarkup(<BotAvatar avatar={avatar} animated={false} />)).toContain('fill="#2563eb"');
      expect(mascotAccent(avatar)).toBe(mascotAccent("mascot:hex:#2563eb"));
    }
    expect(mascotColor("mascot:hex")).toBe("#ee7a32");
    expect(mascotOf("mascot:hex:#bad")).toBeNull();
    expect(botAvatarOf({ id: "alice", avatar: "🤖" })).toBe(`mascot:${defaultMascotId("alice")}`);
    expect(renderToStaticMarkup(<BotAvatar avatar="🦉" />)).toBe("🦉");
  });

  it("offers shape, palette and custom color controls", () => {
    const html = renderToStaticMarkup(<AvatarPicker avatar="mascot:cloud:#2563eb" onChange={() => {}} emojis />);
    expect(html).toContain('aria-label="选择头像 浮云" aria-pressed="true"');
    expect(html).toContain('aria-label="星空蔚蓝" aria-pressed="true"');
    expect(html).toContain('aria-label="自定义颜色"');
    expect(html).toContain("🦉");
  });

  it("finds an unused pair after all shapes and colors are represented", () => {
    const bots = MASCOT_IDS.map((shape, i) => ({ id: String(i), name: String(i), avatar: `mascot:${shape}:${AVATAR_COLORS[i % AVATAR_COLORS.length]![0]}` }));
    const next = newBotAvatar(bots);
    expect(bots.map((bot) => bot.avatar)).not.toContain(next);
  });

  it("does not always start from the same color", () => {
    const colors = new Set([0, 0.3, 0.6, 0.95].map((r) => mascotColor(newBotAvatar([], () => r))));
    expect(colors.size).toBeGreaterThan(1);
  });

  it("prefers unused shapes and colors, including legacy defaults", () => {
    const first = newBotAvatar([]);
    const next = newBotAvatar([{ id: "a", name: "甲", avatar: first }, { id: "b", name: "乙", avatar: null }]);
    expect(mascotOf(next)).not.toBe(mascotOf(first));
    expect(mascotOf(next)).not.toBe(defaultMascotId("b"));
    expect(mascotColor(next)).not.toBe(mascotColor(first));
    expect(mascotColor(next)).not.toBe(mascotColor(botAvatarOf({ id: "b", avatar: null })));
  });
});
