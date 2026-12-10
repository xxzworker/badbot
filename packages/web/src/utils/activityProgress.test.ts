import { describe, expect, it } from "vitest";
import {
  ActivityThrottle,
  formatActivityText,
  formatElapsed,
  MIN_PHRASE_DURATION_MS,
} from "./activityProgress.js";

describe("formatElapsed", () => {
  it("formats seconds under 60", () => {
    expect(formatElapsed(0)).toBe("0秒");
    expect(formatElapsed(5)).toBe("5秒");
    expect(formatElapsed(20)).toBe("20秒");
    expect(formatElapsed(59)).toBe("59秒");
  });

  it("formats minutes and two-digit seconds", () => {
    expect(formatElapsed(60)).toBe("1分00秒");
    expect(formatElapsed(65)).toBe("1分05秒");
    expect(formatElapsed(120)).toBe("2分00秒");
    expect(formatElapsed(754)).toBe("12分34秒");
  });

  it("formats hours, minutes, and two-digit seconds", () => {
    expect(formatElapsed(3600)).toBe("1小时00分00秒");
    expect(formatElapsed(3665)).toBe("1小时01分05秒");
  });
});

describe("formatActivityText", () => {
  it("returns null if phrase is null regardless of elapsed time", () => {
    expect(formatActivityText(null, 10)).toBeNull();
    expect(formatActivityText(null, 25)).toBeNull();
  });

  it("honours a shorter threshold for thinking", () => {
    expect(formatActivityText("正在确认手动触发机制", 9, 10)).toBe("正在确认手动触发机制");
    expect(formatActivityText("正在确认手动触发机制", 25, 10)).toBe("正在确认手动触发机制 · 25秒");
  });

  it("returns raw phrase when elapsed < 20s", () => {
    expect(formatActivityText("正在操作电脑…", 0)).toBe("正在操作电脑…");
    expect(formatActivityText("正在操作电脑…", 19)).toBe("正在操作电脑…");
  });

  it("appends elapsed time when elapsed >= 20s", () => {
    expect(formatActivityText("正在操作电脑…", 20)).toBe("正在操作电脑… · 20秒");
    expect(formatActivityText("正在操作电脑…", 65)).toBe("正在操作电脑… · 1分05秒");
  });
});

describe("ActivityThrottle", () => {
  it("shows the first phrase immediately", () => {
    const throttle = new ActivityThrottle({ minDurationMs: 700 });
    const displayed = throttle.push("正在操作电脑…", 1000);
    expect(displayed).toBe("正在操作电脑…");
    expect(throttle.pending).toBeNull();
  });

  it("holds phrase on screen if changed before minDurationMs", () => {
    const throttle = new ActivityThrottle({ minDurationMs: 700 });
    throttle.push("正在操作电脑…", 1000);

    // After 200ms, tool changes to "正在查看文件…"
    const held = throttle.push("正在查看文件…", 1200);
    expect(held).toBe("正在操作电脑…"); // Still showing the old phrase
    expect(throttle.pending).toBe("正在查看文件…");

    // At 1500ms (500ms elapsed), still held
    const check1 = throttle.tick(1500);
    expect(check1.promoted).toBe(false);
    expect(check1.remainingMs).toBe(200);
    expect(throttle.current).toBe("正在操作电脑…");

    // At 1700ms (700ms elapsed), tick promotes pending phrase
    const check2 = throttle.tick(1700);
    expect(check2.promoted).toBe(true);
    expect(throttle.current).toBe("正在查看文件…");
    expect(throttle.pending).toBeNull();
  });

  it("updates pending phrase if multiple tools run during the throttle window", () => {
    const throttle = new ActivityThrottle({ minDurationMs: 700 });
    throttle.push("正在操作电脑…", 1000);

    // Fast tool switches
    throttle.push("正在查看文件…", 1100);
    throttle.push("正在搜索…", 1300);

    // Still showing original phrase, but latest pending is "正在搜索…"
    expect(throttle.current).toBe("正在操作电脑…");
    expect(throttle.pending).toBe("正在搜索…");

    // At 1700ms, promotes to the latest pending
    throttle.tick(1700);
    expect(throttle.current).toBe("正在搜索…");
  });

  it("switches immediately if previous phrase has exceeded minDurationMs", () => {
    const throttle = new ActivityThrottle({ minDurationMs: 700 });
    throttle.push("正在操作电脑…", 1000);

    // 1000ms later (> 700ms)
    const displayed = throttle.push("正在查看文件…", 2000);
    expect(displayed).toBe("正在查看文件…");
    expect(throttle.pending).toBeNull();
  });

  it("holds a phrase before switching back to typing dots (null)", () => {
    const throttle = new ActivityThrottle({ minDurationMs: 700 });
    throttle.push("正在操作电脑…", 1000);

    // Tools finished right after the phrase appeared: keep it 700 ms, then show dots.
    const held = throttle.push(null, 1200);
    expect(held).toBe("正在操作电脑…");
    expect(throttle.waiting).toBe(true);
    expect(throttle.pending).toBeNull();
    expect(throttle.tick(1500).promoted).toBe(false);
    expect(throttle.tick(1700).promoted).toBe(true);
    expect(throttle.current).toBeNull();
  });

  it("resets cleanly", () => {
    const throttle = new ActivityThrottle({ minDurationMs: 700 });
    throttle.push("正在操作电脑…", 1000);
    throttle.push("正在查看文件…", 1200);

    throttle.reset();
    expect(throttle.current).toBeNull();
    expect(throttle.pending).toBeNull();
  });
});
