import { describe, expect, it } from "vitest";
import { closingChord } from "../remote/desktop.js";
import { createTaskGrant, irreversibleWord, isPaymentUrl, type TaskGrantGate } from "./task-grant.js";

function fakeGate(options: { every?: boolean; deny?: boolean } = {}) {
  const cards: Array<{ command: string; reason: string }> = [];
  const gate: TaskGrantGate = {
    ensureAlways: async (_botId, command, reason) => {
      cards.push({ command, reason });
      if (options.deny === true) throw new Error("用户拒绝执行");
    },
    asksEveryAction: () => options.every === true,
  };
  const grant = createTaskGrant({
    botId: "b",
    task: "在 GitHub 上给 pibot 仓库点星",
    gate,
    describePlace: (place) => `在 ${place} 上操作`,
  });
  return { grant, cards };
}

describe("task grant", () => {
  it("asks once per place, then lets the task act there", async () => {
    const { grant, cards } = fakeGate();
    await grant.ensure({ place: "github.com", detail: "click 星标", subject: "Star 按钮" });
    await grant.ensure({ place: "github.com", detail: "type 搜索框", subject: "搜索框" });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.command).toBe("在 github.com 上操作\n任务：在 GitHub 上给 pibot 仓库点星");
    expect(cards[0]?.reason).toContain("不再逐步确认");
  });

  it("asks again on another site, so a page cannot send the task elsewhere unasked", async () => {
    const { grant, cards } = fakeGate();
    await grant.ensure({ place: "github.com", detail: "click", subject: "Star" });
    await grant.ensure({ place: "evil.example", detail: "click", subject: "Continue" });
    expect(cards.map((card) => card.command.split("\n")[0])).toEqual(["在 github.com 上操作", "在 evil.example 上操作"]);
  });

  it("asks for every irreversible action even inside a grant", async () => {
    const { grant, cards } = fakeGate();
    await grant.ensure({ place: "shop.com", detail: "click 加入购物车", subject: "加入购物车" });
    await grant.ensure({ place: "shop.com", detail: "click 提交订单", subject: "提交订单按钮" });
    await grant.ensure({ place: "shop.com", detail: "click Place order", subject: "Place order" });
    await grant.ensure({ place: "shop.com", detail: "type 地址", subject: "地址", url: "https://shop.com/checkout/step2" });
    await grant.ensure({ place: "工作站", detail: "xdotool key ctrl+w", irreversible: "关窗口、退出或删除：ctrl+w" });
    expect(cards).toHaveLength(5);
    expect(cards[1]).toEqual({ command: "click 提交订单", reason: "在 shop.com 上操作：可能收不回来（提交），每次都要确认" });
    expect(cards[2]?.reason).toContain("Place order");
    expect(cards[3]?.reason).toContain("付款页面");
    expect(cards[4]?.reason).toContain("ctrl+w");
  });

  it("an approved irreversible action also covers the place", async () => {
    const { grant, cards } = fakeGate();
    await grant.ensure({ place: "mail.com", detail: "click 发送", subject: "发送" });
    await grant.ensure({ place: "mail.com", detail: "click 收件箱", subject: "收件箱" });
    expect(cards).toHaveLength(1);
  });

  it("asks for each action in every mode", async () => {
    const { grant, cards } = fakeGate({ every: true });
    await grant.ensure({ place: "github.com", detail: "click a", subject: "a" });
    await grant.ensure({ place: "github.com", detail: "click b", subject: "b" });
    expect(cards.map((card) => card.command)).toEqual(["click a", "click b"]);
    expect(cards[0]?.reason).toContain("每条操作都要确认");
  });

  it("does not remember a denied place", async () => {
    const { grant, cards } = fakeGate({ deny: true });
    await expect(grant.ensure({ place: "github.com", detail: "click", subject: "Star" })).rejects.toThrow("拒绝");
    await expect(grant.ensure({ place: "github.com", detail: "click", subject: "Star" })).rejects.toThrow("拒绝");
    expect(cards).toHaveLength(2);
  });

  it("knows irreversible words, payment pages and closing chords", () => {
    expect(irreversibleWord("确认支付 ¥99")).toBe("支付");
    expect(irreversibleWord("Delete repository")).toBe("Delete");
    expect(irreversibleWord("Postal code")).toBeUndefined();
    expect(irreversibleWord("搜索框")).toBeUndefined();
    expect(isPaymentUrl("https://pay.example.com/x")).toBe(true);
    expect(isPaymentUrl("https://example.com/cart/checkout")).toBe(true);
    expect(isPaymentUrl("https://example.com/paypal-blog")).toBe(false);
    expect(isPaymentUrl("not a url")).toBe(false);
    expect(closingChord("Cmd+Q")).toContain("Cmd+Q");
    expect(closingChord("command+shift+backspace")).toBeDefined();
    expect(closingChord("alt+F4")).toBeDefined();
    expect(closingChord("option+command+escape")).toBeDefined();
    expect(closingChord("ctrl+a")).toBeUndefined();
    expect(closingChord("Return")).toBeUndefined();
  });
});
