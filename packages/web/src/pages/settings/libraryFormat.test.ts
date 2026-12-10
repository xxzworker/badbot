import { describe, expect, it } from "vitest";
import type { LibraryItem } from "@pibot/protocol";
import { groupLibraryByDay, libraryAge, libraryDayLabel, libraryTitle } from "./libraryFormat.js";

const now = new Date(2026, 10, 4, 22, 0).getTime();
const item = (over: Partial<LibraryItem>): LibraryItem => ({
  kind: "image",
  url: "/api/v1/media/a.png",
  messageId: "m",
  role: "user",
  createdAt: now,
  ...over,
});

describe("libraryFormat", () => {
  it("formats phone-style ages", () => {
    expect(libraryAge(now - 10_000, now)).toBe("刚刚");
    expect(libraryAge(now - 27 * 60_000, now)).toBe("27 分钟");
    expect(libraryAge(now - 61 * 60_000, now)).toBe("1 小时");
    expect(libraryAge(now - 3 * 86_400_000, now)).toBe("3 天");
    expect(libraryAge(new Date(2026, 9, 1).getTime(), now)).toBe("10月1日");
  });
  it("labels days in local time", () => {
    expect(libraryDayLabel(new Date(2026, 10, 4, 0, 5).getTime(), now)).toBe("今天");
    expect(libraryDayLabel(new Date(2026, 10, 3, 23, 59).getTime(), now)).toBe("昨天");
    expect(libraryDayLabel(new Date(2025, 10, 3).getTime(), now)).toBe("2025年11月3日");
  });
  it("groups newest-first items by day", () => {
    const groups = groupLibraryByDay(
      [item({ createdAt: now - 1000 }), item({ createdAt: now - 2000 }), item({ createdAt: now - 86_400_000 })],
      now,
    );
    expect(groups.map((g) => [g.label, g.items.length])).toEqual([
      ["今天", 2],
      ["昨天", 1],
    ]);
  });
  it("titles files by name and links by address", () => {
    expect(libraryTitle(item({ name: "IMG_4728.png" }))).toBe("IMG_4728.png");
    expect(libraryTitle(item({ url: "/api/v1/media/%E5%BD%95.mov" }))).toBe("录.mov");
    expect(libraryTitle(item({ kind: "link", url: "http://203.0.113.25/" }))).toBe("203.0.113.25");
  });
});
