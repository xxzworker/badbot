import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { jobNoticeOf } from "../components/MessageBubble.js";

const css = readFileSync(new URL("./chat.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("job notice line", () => {
  it("wraps inside its centred row at every width instead of spilling off both edges", () => {
    expect(css).toMatch(/\.turn-closing-text \{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere;/);
  });

  it("is a small note of at most two lines on a phone", () => {
    const start = css.search(/@media \(max-width: 768px\) \{\s*\.turn-closing-row\.is-job \{/);
    expect(start).toBeGreaterThan(-1);
    const phone = css.slice(start, css.indexOf("\n}\n", start));
    expect(phone).toMatch(/\.turn-closing-row\.is-job \{\s*font-size: var\(--fs-xs\);/);
    expect(phone).toMatch(/-webkit-line-clamp: 2;/);
  });

  it("drops a divider the log drew after the colon, and keeps a real last line", () => {
    const notice = (text: string) => jobNoticeOf({ role: "system", origin: "job", text });
    expect(notice("后台任务「部署」已完成（成功，用时 2 分钟）：────────────")).toBe("后台任务「部署」已完成（成功，用时 2 分钟）");
    expect(notice("后台任务「部署」已完成（成功，用时 2 分钟）：-- -- ==")).toBe("后台任务「部署」已完成（成功，用时 2 分钟）");
    expect(notice("后台任务「部署」已完成（成功，用时 2 分钟）：built in 3s")).toBe("后台任务「部署」已完成（成功，用时 2 分钟）：built in 3s");
  });

  it("is a note, not a bubble, whoever carries it: the job lane, the bot repeating it, or a reload without origin", () => {
    const line = "后台任务「部署京东云」已完成（成功，用时 2 分钟）";
    expect(jobNoticeOf({ role: "system", text: line })).toBe(line);
    expect(jobNoticeOf({ role: "assistant", origin: "job", text: line })).toBe(line);
    expect(jobNoticeOf({ role: "assistant", text: `${line}：-----` })).toBe(line);
  });

  it("turns a model echo of the raw [JOB:done] prompt into the same short note", () => {
    const echo = "[JOB:done] 部署京东云 结束（成功，用时 2 分钟）\n作业 j-1 · 日志 /tmp/j-1.log\n\nok";
    expect(jobNoticeOf({ role: "assistant", text: echo })).toBe("后台任务「部署京东云」结束（成功，用时 2 分钟）");
  });

  it("leaves the owner's words and the bot's own longer answers as bubbles", () => {
    expect(jobNoticeOf({ role: "user", text: "后台任务「部署」已完成" })).toBeUndefined();
    expect(jobNoticeOf({ role: "user", text: "[JOB:done] 部署 结束（成功）" })).toBeUndefined();
    expect(jobNoticeOf({ role: "assistant", origin: "job", text: "部署做完了，三台机器都已更新。" })).toBeUndefined();
    expect(jobNoticeOf({ role: "assistant", text: "后台任务「部署」已完成。\n\n接下来我会检查日志。" })).toBeUndefined();
  });
});
