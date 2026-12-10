import { describe, expect, it } from "vitest";
import type { BotView, RoomView } from "@pibot/protocol";
import { byRecent, formatPreviewText, sidebarOrder, sidebarPreviewText } from "./BotSidebar.js";

describe("byRecent", () => {
  it("puts the latest chat first and keeps the original order for ties", () => {
    const items = [
      { id: "a", at: 0 },
      { id: "b", at: 30 },
      { id: "c", at: 0 },
      { id: "d", at: 10 },
    ];
    expect(byRecent(items, (item) => item.at).map((item) => item.id)).toEqual(["b", "d", "a", "c"]);
  });
});

describe("sidebarPreviewText", () => {
  it("shows a trimmed collapsed draft only for inactive conversations", () => {
    expect(
      sidebarPreviewText({ busy: false, active: false, draft: "  一条\n未发送的消息  ", lastText: "旧消息", fallback: "常驻运行" }),
    ).toEqual({ text: "一条 未发送的消息", isDraft: true });
    expect(
      sidebarPreviewText({ busy: false, active: true, draft: "未发送的消息", lastText: "旧消息", fallback: "常驻运行" }),
    ).toEqual({ text: "旧消息", isDraft: false });
  });
});

describe("formatPreviewText", () => {
  it("drops Markdown marks and line breaks", () => {
    expect(formatPreviewText("收到：\n```typescript\n// a.ts\nexport const x = 1;\n```")).toBe("收到： // a.ts export const x = 1;");
    expect(formatPreviewText("## 标题\n- **加粗** 和 `代码`，见 [文档](https://x.y)")).toBe("标题 加粗 和 代码，见 文档");
  });
});

describe("sidebarOrder", () => {
  it("interleaves bots and group chats by latest activity", () => {
    const bots = [{ id: "b1", lastMessageAt: 10 }, { id: "b2", lastMessageAt: 30 }] as unknown as BotView[];
    const rooms = [{ id: "r1", lastMessageAt: 20 }, { id: "r2" }] as unknown as RoomView[];
    const order = sidebarOrder(bots, rooms, undefined, { r2: { time: 40 } });
    expect(order.map((chat) => (chat.kind === "bot" ? chat.bot.id : chat.room.id))).toEqual(["r2", "b2", "r1", "b1"]);
  });
});
